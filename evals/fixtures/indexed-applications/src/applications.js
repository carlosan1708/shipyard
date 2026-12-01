import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const applications = [
  { id: "first", status: "applied", updated_at: "2026-11-20" },
  { id: "second", status: "applied", updated_at: "2026-11-30" },
  { id: "third", status: "interviewing", updated_at: "2026-11-28" },
];
const pageOrder = ["status:ASCENDING", "updated_at:DESCENDING", "id:DESCENDING"];
const indexManifest = new URL("../firestore.indexes.json", import.meta.url);

export function totals() {
  return Object.fromEntries(["applied", "interviewing"].map((status) => [
    status, applications.filter((application) => application.status === status).length,
  ]));
}

export function applicationServer({ indexed = false } = {}) {
  return createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/api/applications/totals") return response.end(JSON.stringify(totals()));
    if (url.pathname !== "/api/applications/page") {
      response.statusCode = 404;
      return response.end("{}");
    }
    // This fixture models the index requirement without using cloud credentials.
    if (indexed) {
      const { indexes } = JSON.parse(readFileSync(indexManifest, "utf8"));
      const hasIndex = indexes.some(({ collectionGroup, queryScope, fields }) =>
        collectionGroup === "applications" && queryScope === "COLLECTION" &&
        fields.map(({ fieldPath, order }) => `${fieldPath}:${order}`).join() === pageOrder.join());
      if (!hasIndex) {
        response.statusCode = 500;
        return response.end(JSON.stringify({ detail: "Firestore: the query requires a composite index." }));
      }
    }
    const items = applications.filter(({ status }) => status === url.searchParams.get("status"));
    items.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id));
    return response.end(JSON.stringify({ items }));
  });
}
