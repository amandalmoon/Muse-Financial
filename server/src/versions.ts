// Research history versioning: snapshot an entity before every update
// so past evidence and research state survive later edits. Kept in its
// own module to avoid import cycles between institute/intelligence/agent.

import { eq } from "drizzle-orm";
import type { Ctx } from "@hatch/space-sdk";
import * as schema from "./schema";

export async function snapshotVersion(
  ctx: Ctx, entityType: string, entityId: string,
  snapshot: unknown, changeNote: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const existing = await db.select({ id: schema.researchVersions.id })
    .from(schema.researchVersions)
    .where(eq(schema.researchVersions.entityId, entityId));
  await db.insert(schema.researchVersions).values({
    entityType, entityId, version: existing.length + 1,
    snapshotJson: JSON.stringify(snapshot),
    changeNote, createdAt: new Date(),
  });
}
