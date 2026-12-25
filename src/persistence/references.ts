import type { ArtifactPin, LineageEndpoint } from "../contracts/canonical/index.js";
import type { CanonicalRecord } from "./contracts.js";

type Reference = { field: string; kind: "subject" | "revision"; id: string };

// The structural store also accepts partial records. Keep original positions
// even when an entry contributes no references.
function each<T>(items: readonly T[] | undefined, visit: (item: T, index: number) => void): void {
  if (Array.isArray(items)) items.forEach((item, index) => {
    if (item != null) visit(item, index);
  });
}

/**
 * Direct links in one revision, in fixed field order and numeric array order.
 * The index in this result identifies an occurrence, even for repeated IDs.
 * Only schema keys and array indexes enter the JSON Pointers. IDs stay opaque.
 */
export function recordReferences(record: CanonicalRecord): readonly Reference[] {
  const links: Reference[] = [];
  function subject(field: string, id: string | undefined) {
    if (typeof id === "string") links.push({ field, kind: "subject", id });
  }
  function revision(field: string, id: string | undefined) {
    if (typeof id === "string") links.push({ field, kind: "revision", id });
  }
  function endpoint(path: string, end: LineageEndpoint) {
    if (end?.kind === "model") subject(`${path}/modelId`, end.modelId);
    if (end?.kind === "model-version") subject(`${path}/modelVersionId`, end.modelVersionId);
  }
  function artifactPin(path: string, pin: ArtifactPin) {
    subject(`${path}/artifactId`, pin?.artifactId);
    revision(`${path}/artifactRevisionId`, pin?.artifactRevisionId);
  }

  if (record.recordType !== "change") revision("/previousRevisionId", record.previousRevisionId);
  if (record.recordType === "package-manifest" || record.recordType === "completeness-assessment") {
    subject("/revisionContext/sourceId", record.revisionContext?.sourceId);
    subject("/revisionContext/time/sourceId", record.revisionContext?.time?.sourceId);
  }

  switch (record.recordType) {
    case "model":
    case "model-version":
    case "artifact":
      if (record.recordType === "model-version" && record.modelId !== "unresolved") {
        subject("/modelId", record.modelId);
      }
      each(record.sources, (s, i) => subject(`/sources/${i}/sourceId`, s.sourceId));
      if (record.recordType === "artifact") {
        each(record.memberships, (m, i) => {
          subject(`/memberships/${i}/modelVersionId`, m.modelVersionId);
          subject(`/memberships/${i}/sourceId`, m.sourceId);
        });
        each(record.acquisitions, (a, i) => subject(`/acquisitions/${i}/sourceId`, a.sourceId));
        each(record.derivedFrom, (edge, i) => {
          subject(`/derivedFrom/${i}/artifactId`, edge.artifactId);
          subject(`/derivedFrom/${i}/sourceId`, edge.sourceId);
        });
      }
      break;
    case "source":
      subject("/assertedIdentity/assertedBy", record.assertedIdentity?.assertedBy);
      subject("/verifiedIdentity/verifiedBy", record.verifiedIdentity?.verifiedBy);
      each(record.controlEvidence, (e, i) => subject(`/controlEvidence/${i}/assertedBy`, e.assertedBy));
      each(record.affiliations, (a, i) => {
        subject(`/affiliations/${i}/sourceId`, a.sourceId);
        subject(`/affiliations/${i}/assertedBy`, a.assertedBy);
      });
      break;
    case "release-assertion":
    case "lineage-assertion":
      subject("/sourceId", record.sourceId);
      subject("/assertedAt/sourceId", record.assertedAt?.sourceId);
      if (record.recordType === "release-assertion") {
        subject("/eventTime/sourceId", record.eventTime?.sourceId);
        subject("/modelVersionId", record.modelVersionId);
        each(record.artifactIds, (id, i) => subject(`/artifactIds/${i}`, id));
      } else {
        endpoint("/child", record.child);
        each<LineageEndpoint>(record.parents, (parent, i) => endpoint(`/parents/${i}`, parent));
      }
      break;
    case "package-manifest":
      subject("/sourceId", record.sourceId);
      if (record.version?.kind === "resolved") subject("/version/modelVersionId", record.version.modelVersionId);
      each(record.components, (component, i) => {
        subject(`/components/${i}/sourceId`, component.sourceId);
        if (component.reference?.kind === "resolved") {
          subject(`/components/${i}/reference/artifactId`, component.reference.artifactId);
        }
      });
      break;
    case "completeness-assessment":
      subject("/manifest/manifestId", record.manifest?.manifestId);
      revision("/manifest/manifestRevisionId", record.manifest?.manifestRevisionId);
      subject("/assessor/sourceId", record.assessor?.sourceId);
      subject("/assessedAt/sourceId", record.assessedAt?.sourceId);
      break;
    case "occurrence":
    case "transformation":
      if (record.recordType === "occurrence") {
        artifactPin("/artifact", record.artifact);
        subject("/originSourceId", record.originSourceId);
        for (const field of ["location", "capture"] as const) {
          const context = record[field];
          if (context?.state === "known") subject(`/${field}/sourceId`, context.sourceId);
        }
      } else {
        each(record.inputs, (input, i) => {
          if (input.kind === "exact") artifactPin(`/inputs/${i}/pin`, input.pin);
        });
        artifactPin("/output", record.output);
        each(record.occurrences, (pin, i) => {
          subject(`/occurrences/${i}/occurrenceId`, pin.occurrenceId);
          revision(`/occurrences/${i}/occurrenceRevisionId`, pin.occurrenceRevisionId);
        });
        for (const field of ["tool", "toolVersion", "implementation", "configuration", "actor"] as const) {
          const context = record[field];
          if (context?.state === "known") subject(`/${field}/sourceId`, context.sourceId);
        }
      }
      subject("/attribution/sourceId", record.attribution?.sourceId);
      subject("/time/sourceId", record.time?.sourceId);
      break;
    case "change":
      revision("/targetRevisionId", record.targetRevisionId);
      revision("/replacementRevisionId", record.replacementRevisionId);
      each(record.evidenceRevisionIds, (id, i) => revision(`/evidenceRevisionIds/${i}`, id));
      subject("/sourceId", record.sourceId);
      subject("/assertedAt/sourceId", record.assertedAt?.sourceId);
      break;
    default:
      record satisfies never;
  }
  return links;
}
