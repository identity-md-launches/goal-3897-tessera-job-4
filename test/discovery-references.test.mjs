import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseCanonicalRecord } from "../dist/contracts/canonical/index.js";
import { recordReferences } from "../dist/persistence/references.js";
import { revisionRow } from "./support/persistence/conformance.mjs";

function fixture(path) {
  return JSON.parse(readFileSync(new URL(`../fixtures/canonical/${path}.json`, import.meta.url), "utf8"));
}

// A bare pointer names a subject. Mark every exact revision explicitly.
const pin = field => ({ field, kind: "revision" });
const previous = pin("/previousRevisionId");
const context = [previous, "/revisionContext/sourceId", "/revisionContext/time/sourceId"];
const assertion = ["/sourceId", "/assertedAt/sourceId"];
const event = ["/attribution/sourceId", "/time/sourceId"];

function check(record, fields) {
  parseCanonicalRecord(record);
  const expected = fields.map(entry => {
    const { field, kind } = typeof entry === "string" ? { field: entry, kind: "subject" } : entry;
    const id = field.slice(1).split("/").reduce((obj, key) => obj[key], record);
    assert.equal(typeof id, "string", field);
    return { field, kind, id };
  });
  const before = structuredClone(record);
  assert.deepEqual(recordReferences(record), expected);
  assert.deepEqual(record, before);
  const reordered = JSON.parse(JSON.stringify(record), (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).reverse()) : value);
  assert.deepEqual(recordReferences(reordered), expected);
}

const cases = {
  "model/valid/full": [previous, "/sources/0/sourceId", "/sources/1/sourceId"],
  "model/valid/minimal": [],
  "model-version/valid/full": [previous, "/modelId", "/sources/0/sourceId"],
  "model-version/valid/unresolved": [],
  "artifact/valid/full": [
    previous, "/sources/0/sourceId",
    "/memberships/0/modelVersionId", "/memberships/0/sourceId",
    "/memberships/1/modelVersionId", "/memberships/1/sourceId",
    "/acquisitions/0/sourceId", "/derivedFrom/0/artifactId", "/derivedFrom/0/sourceId",
  ],
  "source/valid/full": [
    previous, "/assertedIdentity/assertedBy", "/verifiedIdentity/verifiedBy",
    "/controlEvidence/0/assertedBy", "/affiliations/0/sourceId", "/affiliations/0/assertedBy",
  ],
  "release-assertion/valid/first-publication": [
    ...assertion, "/eventTime/sourceId", "/modelVersionId", "/artifactIds/0",
  ],
  "lineage-assertion/valid/fork": [...assertion, "/child/modelId", "/parents/0/modelId"],
  "lineage-assertion/valid/merge-of": [
    ...assertion, "/child/modelVersionId", "/parents/0/modelVersionId", "/parents/1/modelVersionId",
  ],
  "package-manifest/valid/minimal": ["/sourceId"],
  "package-manifest/valid/full": [
    ...context, "/sourceId", "/version/modelVersionId",
    "/components/0/sourceId", "/components/0/reference/artifactId",
    "/components/1/sourceId", "/components/1/reference/artifactId",
    "/components/2/sourceId", "/components/3/sourceId", "/components/3/reference/artifactId",
    "/components/4/sourceId",
  ],
  "completeness-assessment/valid/full": [
    ...context, "/manifest/manifestId", pin("/manifest/manifestRevisionId"),
    "/assessor/sourceId", "/assessedAt/sourceId",
  ],
  "occurrence/valid-complete-receipt": [
    "/artifact/artifactId", pin("/artifact/artifactRevisionId"), "/originSourceId",
    "/location/sourceId", "/capture/sourceId", ...event,
  ],
  "transformation/valid-derived-exact-inputs": [
    "/inputs/0/pin/artifactId", pin("/inputs/0/pin/artifactRevisionId"),
    "/inputs/1/pin/artifactId", pin("/inputs/1/pin/artifactRevisionId"),
    "/output/artifactId", pin("/output/artifactRevisionId"),
    "/occurrences/0/occurrenceId", pin("/occurrences/0/occurrenceRevisionId"),
    "/tool/sourceId", "/toolVersion/sourceId", "/implementation/sourceId",
    "/configuration/sourceId", "/actor/sourceId", ...event,
  ],
  "transformation/valid-unresolved-input": [
    "/output/artifactId", pin("/output/artifactRevisionId"), "/actor/sourceId", ...event,
  ],
  "change/valid/correction": [pin("/targetRevisionId"), pin("/evidenceRevisionIds/0"), ...assertion],
  "change/valid/supersession": [pin("/targetRevisionId"), pin("/replacementRevisionId"), ...assertion],
};

for (const [path, fields] of Object.entries(cases)) {
  test(`direct references in ${path}`, () => check(fixture(path), fields));
}

test("opaque subjects retain spelling and numeric array order, even for revision-like IDs", () => {
  const release = fixture("release-assertion/valid/artifact-only-unknown-times");
  release.artifactIds = [
    "unresolved", "unknown", "__proto__", "a/b~c", "a\0b", "  padded ", "é", "e\u0301",
    "A", "a", fixture("model/valid/full").revisionId,
  ];
  check(release, [...assertion, "/eventTime/sourceId", ...release.artifactIds.map((_, i) => `/artifactIds/${i}`)]);
});

test("repeated sources remain separate while acquisition keys and prose never add links", () => {
  const receipt = fixture("occurrence/valid-complete-receipt");
  receipt.acquisitionId = receipt.artifact.artifactRevisionId;
  receipt.capture.value = receipt.artifact.artifactId;
  receipt.limitations = [receipt.originSourceId];
  check(receipt, cases["occurrence/valid-complete-receipt"]);
  assert.equal(recordReferences(receipt).filter(link => link.id === receipt.originSourceId).length, 5);
});

test("structural store rows need no schema validation and incidental ID fields are ignored", () => {
  assert.deepEqual(recordReferences(revisionRow(1).record), []);
  const { record } = revisionRow(2, {
    previousRevisionId: "revision-1",
    extra: {
      sourceId: "extra", targetRevisionId: "extra", metadata: { artifactId: "extra" },
      memberships: null, sources: [null, { sourceId: "source-1" }],
    },
  });
  assert.deepEqual(recordReferences(record), [
    { field: "/previousRevisionId", kind: "revision", id: "revision-1" },
    { field: "/sources/1/sourceId", kind: "subject", id: "source-1" },
  ]);
});

test("an unresolved input does not shift the pointer for a later exact input", () => {
  const transform = fixture("transformation/valid-unresolved-input");
  const exact = fixture("transformation/valid-derived-exact-inputs").inputs[0];
  transform.inputs[0].description = exact.pin.artifactId;
  transform.inputs.push(exact);
  check(transform, [
    "/inputs/1/pin/artifactId", pin("/inputs/1/pin/artifactRevisionId"),
    ...cases["transformation/valid-unresolved-input"],
  ]);
});

test("change evidence pins keep their own positions and do not expand the target's scope", () => {
  const change = fixture("change/valid/correction");
  change.evidenceRevisionIds.push(fixture("model/valid/full").revisionId);
  change.reason = change.targetRevisionId;
  check(change, [
    pin("/targetRevisionId"), pin("/evidenceRevisionIds/0"), pin("/evidenceRevisionIds/1"), ...assertion,
  ]);
});
