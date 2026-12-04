// Policy order (netbox-load-balancer 0.9.0 R7): a virtual server's policies
// are read in evaluation order, and a list written over REST is stored in the
// order sent.
import { describe, expect, it } from "vitest";
import {
  attachPolicyOrder,
  policyAttachmentsPath,
  renderNetboxApp,
  unorderedAttachmentCount,
} from "../netboxAs3";
import {
  buildManifest,
  computeUpdates,
  desiredPolicyOrder,
  type PolicySlot,
  type WriteOp,
} from "../as3ToNetbox";
import { renameInManifest } from "../rename";

type Dict = Record<string, unknown>;

const standard = (id: number, name: string, rule: string): Dict => ({
  id,
  name,
  policy_type: "standard",
  rules: {
    class: "Endpoint_Policy",
    strategy: "first-match",
    rules: [{ name: rule, conditions: [], actions: [] }],
  },
});
const irule = (id: number, name: string, persistence = false): Dict => ({
  id,
  name,
  policy_type: "irule",
  is_persistence: persistence,
  rules: { class: "iRule", iRule: `when HTTP_REQUEST { # ${name}\n}` },
});

/** One virtual server with the given policies, in the order given. `stored`
 * adds the REST policy_attachments a plugin with R7 reports. */
function appWith(policies: Dict[], stored: (number | null)[] | null = null): Dict {
  const vs: Dict = {
    id: 10,
    name: "vs_order",
    protocol: "http",
    service_port: 80,
    enabled: true,
    vs_type: "standard",
    cluster: { id: 5, name: "cluster-a" },
    virtual_addresses: [{ id: 90, address: "10.0.0.9/32" }],
    persistence: policies.some((p) => p.is_persistence) ? ["universal"] : [],
    policies,
  };
  if (stored)
    vs.policy_attachments = policies.map((p, i) => ({
      policy: p.id,
      priority: stored[i],
    }));
  return { id: 1, name: "order-app", description: "", virtual_servers: [vs] };
}

function fresh(app: Dict) {
  const { declaration, warnings } = renderNetboxApp(app);
  const manifest = buildManifest(app, declaration);
  const copy = JSON.parse(JSON.stringify(declaration)) as Dict;
  return {
    declaration: copy,
    manifest,
    warnings,
    vs: (copy[manifest.appKey] as Dict).vs_order as Dict,
    application: copy[manifest.appKey] as Dict,
  };
}

const policyOps = (declaration: Dict, manifest: ReturnType<typeof buildManifest>) =>
  computeUpdates(declaration, manifest)
    .updates.flatMap((u) => u.ops)
    .filter(
      (o): o is Extract<WriteOp, { op: "vs-links" }> =>
        o.op === "vs-links" && o.field === "policies"
    );

describe("desiredPolicyOrder", () => {
  const slot = (key: string, role: PolicySlot["role"]): PolicySlot => ({
    key,
    id: 1,
    role,
  });
  const loaded = [
    slot("ir_a", "irule"),
    slot("pol", "standard"),
    slot("ir_b", "irule"),
    slot("persist", "persistence"),
  ];

  it("is the loaded order when the declaration states the same", () => {
    expect(desiredPolicyOrder(loaded, "pol", ["ir_a", "ir_b"])).toEqual([
      "ir_a",
      "pol",
      "ir_b",
      "persist",
    ]);
  });

  it("moves only the iRules, within their own places", () => {
    expect(desiredPolicyOrder(loaded, "pol", ["ir_b", "ir_a"])).toEqual([
      "ir_b",
      "pol",
      "ir_a",
      "persist",
    ]);
  });

  it("drops a place left over and puts extra iRules after the last one", () => {
    expect(desiredPolicyOrder(loaded, "pol", ["ir_b"])).toEqual([
      "ir_b",
      "pol",
      "persist",
    ]);
    expect(desiredPolicyOrder(loaded, "pol", ["ir_a", "ir_b", "ir_c"])).toEqual([
      "ir_a",
      "pol",
      "ir_b",
      "ir_c",
      "persist",
    ]);
  });

  it("puts iRules at the end when there was no iRule place", () => {
    expect(
      desiredPolicyOrder([slot("pol", "standard")], "pol", ["ir_a", "ir_b"])
    ).toEqual(["pol", "ir_a", "ir_b"]);
  });

  it("swaps, detaches or adds the endpoint policy in place", () => {
    expect(desiredPolicyOrder(loaded, "pol_new", ["ir_a", "ir_b"])).toEqual([
      "ir_a",
      "pol_new",
      "ir_b",
      "persist",
    ]);
    expect(desiredPolicyOrder(loaded, null, ["ir_a", "ir_b"])).toEqual([
      "ir_a",
      "ir_b",
      "persist",
    ]);
    expect(desiredPolicyOrder([slot("ir_a", "irule")], "pol", ["ir_a"])).toEqual([
      "pol",
      "ir_a",
    ]);
  });

  it("keeps every member of a merged view where it was", () => {
    const merged = [
      slot("pol_b", "standard"),
      slot("ir_a", "irule"),
      slot("pol_a", "standard"),
      slot("ir_b", "irule"),
    ];
    expect(desiredPolicyOrder(merged, "keep", ["ir_b", "ir_a"])).toEqual([
      "pol_b",
      "ir_b",
      "pol_a",
      "ir_a",
    ]);
  });
});

describe("reading the stored order", () => {
  it("asks REST for the application's virtual servers, a page at a time", () => {
    expect(policyAttachmentsPath(236, 50)).toBe(
      "/api/plugins/netbox-load-balancer/virtual-servers/?application_id=236&fields=id,policy_attachments&limit=50&offset=0"
    );
    expect(policyAttachmentsPath("236", 50, 100)).toMatch(/limit=50&offset=100$/);
  });

  it("copies policy_attachments onto the matching virtual server only", () => {
    const app = appWith([standard(20, "pol_a", "a")]);
    attachPolicyOrder(app, [
      { id: 10, policy_attachments: [{ policy: 20, priority: 10 }] },
      { id: 99, policy_attachments: [] },
    ]);
    const vs = (app.virtual_servers as Dict[])[0];
    expect(vs.policy_attachments).toEqual([{ policy: 20, priority: 10 }]);
    expect(unorderedAttachmentCount(vs)).toBe(0);
  });

  it("leaves the graph alone when the plugin reports no attachments", () => {
    const app = appWith([standard(20, "pol_a", "a")]);
    attachPolicyOrder(app, [{ id: 10 }]); // a plugin before R7: ids only
    const vs = (app.virtual_servers as Dict[])[0];
    expect("policy_attachments" in vs).toBe(false);
    expect(unorderedAttachmentCount(vs)).toBeNull();
    expect(buildManifest(app, renderNetboxApp(app).declaration).policyOrderStored).toBe(
      false
    );
  });
});

describe("rendering in evaluation order", () => {
  it("merges standard policies in the order they arrive, not by name", () => {
    const { application, warnings } = fresh(
      appWith([standard(21, "pol_z", "first"), standard(20, "pol_a", "second")], [10, 20])
    );
    const merged = application["vs_order-endpoint-policy"] as Dict;
    expect((merged.rules as Dict[]).map((r) => r.name)).toEqual(["first", "second"]);
    expect(warnings).toEqual([]);
  });

  it("lists iRules in the order they arrive", () => {
    const { vs } = fresh(appWith([irule(31, "ir_z"), irule(30, "ir_a")], [10, 20]));
    expect(vs.iRules).toEqual(["ir_z", "ir_a"]);
  });

  it("warns when a merged policy or an iRules list has no order on record", () => {
    const merged = fresh(
      appWith([standard(20, "pol_a", "a"), standard(21, "pol_b", "b")], [null, null])
    );
    expect(merged.warnings).toHaveLength(1);
    expect(merged.warnings[0]).toMatch(
      /no evaluation order on record for 2 of its 2 policies.*merged endpoint policy's rules.*Change order/
    );
    const partly = fresh(
      appWith([irule(30, "ir_a"), irule(31, "ir_b"), irule(32, "ir_c")], [10, null, null])
    );
    expect(partly.warnings[0]).toMatch(/for 2 of its 3 policies.*the iRules list/);
  });

  it("does not warn where the declaration states no order, or nothing is known", () => {
    // One endpoint policy and one iRule: AS3 has no order between the two.
    expect(
      fresh(appWith([standard(20, "pol_a", "a"), irule(30, "ir_a")], [null, null])).warnings
    ).toEqual([]);
    // A persistence iRule is not in the iRules list.
    expect(
      fresh(appWith([irule(30, "ir_a"), irule(31, "ir_p", true)], [null, null])).warnings
    ).toEqual([]);
    // No policy_attachments: a plugin before R7, nothing to report.
    expect(
      fresh(appWith([standard(20, "pol_a", "a"), standard(21, "pol_b", "b")])).warnings
    ).toEqual([]);
  });
});

describe("pushing the order", () => {
  const mixed = () =>
    appWith(
      [irule(30, "ir_a"), standard(20, "pol", "r"), irule(31, "ir_b"), irule(32, "ir_p", true)],
      [10, 20, 30, 40]
    );

  it("round-trips an ordered virtual server without a write or a note", () => {
    const { declaration, manifest } = fresh(mixed());
    expect(manifest.policyOrderStored).toBe(true);
    expect(computeUpdates(declaration, manifest)).toMatchObject({
      updates: [],
      notes: [],
    });
  });

  it("writes a change of order alone, as the complete list", () => {
    const { declaration, manifest, vs } = fresh(mixed());
    vs.iRules = ["ir_b", "ir_a"];
    expect(policyOps(declaration, manifest)).toEqual([
      {
        op: "vs-links",
        field: "policies",
        // The endpoint policy and the persistence iRule keep their places.
        targetKeys: ["ir_b", "pol", "ir_a", "ir_p"],
        label: 'reorder policies: "ir_b", "pol", "ir_a", "ir_p"',
      },
    ]);
  });

  it("keeps the persistence iRule attached when another link changes", () => {
    const { declaration, manifest, vs } = fresh(mixed());
    vs.iRules = ["ir_b"];
    expect(policyOps(declaration, manifest)).toMatchObject([
      {
        targetKeys: ["ir_b", "pol", "ir_p"],
        label: 'link policies to "ir_b", "pol", "ir_p"',
      },
    ]);
  });

  it("places a newly attached iRule after the others", () => {
    const { declaration, manifest, vs } = fresh(mixed());
    vs.iRules = ["ir_a", "ir_b", "ir_new"];
    expect(policyOps(declaration, manifest)[0].targetKeys).toEqual([
      "ir_a",
      "pol",
      "ir_b",
      "ir_new",
      "ir_p",
    ]);
  });

  it("notes a change of order a plugin before R7 cannot store", () => {
    const app = mixed();
    delete (app.virtual_servers as Dict[])[0].policy_attachments;
    const { declaration, manifest, vs } = fresh(app);
    vs.iRules = ["ir_b", "ir_a"];
    const { updates, notes } = computeUpdates(declaration, manifest);
    expect(updates).toEqual([]);
    expect(notes.join(" ")).toMatch(/did not report a stored policy order/);
  });

  it("reorders iRules beside a merged policy, carrying its members by id", () => {
    const { declaration, manifest, vs } = fresh(
      appWith(
        [
          standard(21, "pol_z", "first"),
          irule(30, "ir_a"),
          standard(20, "pol_a", "second"),
          irule(31, "ir_b"),
        ],
        [10, 20, 30, 40]
      )
    );
    // Untouched, the merged view is neither a write nor a note.
    expect(computeUpdates(declaration, manifest)).toMatchObject({
      updates: [],
      notes: [],
    });
    vs.iRules = ["ir_b", "ir_a"];
    expect(policyOps(declaration, manifest)).toEqual([
      {
        op: "vs-links",
        field: "policies",
        targetKeys: ["pol_z", "ir_b", "pol_a", "ir_a"],
        // The merged members have no manifest entry to resolve them by.
        knownIds: { pol_z: 21, pol_a: 20 },
        label: 'reorder policies: "pol_z", "ir_b", "pol_a", "ir_a"',
      },
    ]);
  });

  it("follows a rename", () => {
    const { manifest } = fresh(mixed());
    renameInManifest(manifest, "ir_a", "ir_renamed");
    const entry = manifest.entries.find((e) => e.as3Key === "vs_order");
    expect(entry?.policyOrder?.map((s) => s.key)).toEqual([
      "ir_renamed",
      "pol",
      "ir_b",
      "ir_p",
    ]);
  });
});
