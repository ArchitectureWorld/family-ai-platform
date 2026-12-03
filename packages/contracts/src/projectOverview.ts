import { z } from 'zod';

/** Read-only presentation over authorized Canvas Workflows, never a knowledge graph. */
export const PROJECT_OVERVIEW_PROTOCOL_VERSION = 1 as const;
const unknownMetadata = z.object({ status: z.literal('unknown') }).strict();
const scopedRef = (prefix: string) => z.string().regex(new RegExp(`^${prefix}:[a-z0-9][a-z0-9._:-]{1,126}$`));

/** The authenticated server determines scope and visibility; callers cannot select either. */
export const projectOverviewRequestSchema = z.object({ action: z.literal('project-overview') }).strict();
export const projectOverviewResponseSchema = z.object({
  protocolVersion: z.literal(PROJECT_OVERVIEW_PROTOCOL_VERSION),
  scope: z.object({ familyRef: scopedRef('family'), personRef: scopedRef('person') }).strict(),
  container: z.object({
    kind: z.literal('display_workspace'),
    label: z.string().trim().min(1).max(160),
    semantics: z.literal('presentation_only'),
  }).strict(),
  projectSizing: z.literal('equal'),
  visibleProjectCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  projects: z.array(z.object({
    workflowId: z.uuid(),
    title: z.string().trim().min(1).max(160),
    contentCounts: z.object({
      researchQuestions: unknownMetadata,
      materials: unknownMetadata,
      analysisBranches: unknownMetadata,
      outcomes: unknownMetadata,
    }).strict(),
    parsingCoverage: unknownMetadata,
  }).strict()),
  edges: z.array(z.never()).max(0),
}).strict().superRefine((value, context) => {
  if (value.visibleProjectCount !== value.projects.length || new Set(value.projects.map(project => project.workflowId.toLowerCase())).size !== value.projects.length) {
    context.addIssue({ code: 'custom', message: 'Visible project count must match unique authorized Workflows' });
  }
});

/** Schema validation does not establish authorization; readers must recheck live identity and ACLs. */
export type ProjectOverview = z.infer<typeof projectOverviewResponseSchema>;
