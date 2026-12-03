import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { projectOverviewRequestSchema, projectOverviewResponseSchema, webEntryContextResponseSchema } from '../src/index.js';

const unknown = { status: 'unknown' };
const project = {
  workflowId: '11111111-1111-4111-8111-111111111111',
  title: '真实项目',
  contentCounts: { researchQuestions: unknown, materials: unknown, analysisBranches: unknown, outcomes: unknown },
  parsingCoverage: unknown,
};
const overview = {
  protocolVersion: 1,
  scope: { familyRef: 'family:one', personRef: 'person:one' },
  container: { kind: 'display_workspace', label: '当前可见工作区', semantics: 'presentation_only' },
  projectSizing: 'equal',
  visibleProjectCount: 1,
  projects: [project],
  edges: [],
};

describe('additive authorized project overview contract', () => {
  it('accepts existing validated Family Web Entry fixture scope unchanged', () => {
    const entry = webEntryContextResponseSchema.parse(JSON.parse(readFileSync(new URL('../fixtures/web-entry/context-response.json', import.meta.url), 'utf8')));
    const scope = { familyRef: entry.context.family.familyRef, personRef: entry.context.person.personRef };
    expect(projectOverviewResponseSchema.parse({ ...overview, scope }).scope).toEqual(scope);
  });
  it('reads the overview without accepting client identity or selected foreign projects', () => {
    expect(projectOverviewRequestSchema.parse({ action: 'project-overview' })).toEqual({ action: 'project-overview' });
    for (const extra of [{ familyRef: 'family:foreign' }, { personRef: 'person:foreign' }, { workflowId: project.workflowId }, { actorContext: {} }]) {
      expect(projectOverviewRequestSchema.safeParse({ action: 'project-overview', ...extra }).success).toBe(false);
    }
  });
  it('preserves original Workflow identity and explicitly unknown content, including empty views', () => {
    expect(projectOverviewResponseSchema.parse(overview)).toEqual(overview);
    expect(projectOverviewResponseSchema.parse({ ...overview, visibleProjectCount: 0, projects: [] })).toMatchObject({ visibleProjectCount: 0, projects: [] });
    expect(projectOverviewResponseSchema.parse({ ...overview, projects: [{ ...project, title: '  项目标题  ' }] }).projects[0]?.title).toBe('项目标题');
  });
  it('counts only the visible projects with a safe nonnegative integer', () => {
    for (const visibleProjectCount of [-1, 0, 2, 0.5, Number.MAX_SAFE_INTEGER + 1, '1']) {
      expect(projectOverviewResponseSchema.safeParse({ ...overview, visibleProjectCount }).success).toBe(false);
    }
  });
  it('rejects fabricated counts or coverage rather than treating unknown as zero', () => {
    for (const key of ['researchQuestions', 'materials', 'analysisBranches', 'outcomes']) {
      for (const value of [0, -1, { status: 'known', value: 0 }, { status: 'unknown', value: 0 }]) {
        expect(projectOverviewResponseSchema.safeParse({ ...overview, projects: [{ ...project, contentCounts: { ...project.contentCounts, [key]: value } }] }).success).toBe(false);
      }
    }
    for (const parsingCoverage of [0, 1, 'complete', { status: 'complete' }, { status: 'unknown', ratio: 1 }]) {
      expect(projectOverviewResponseSchema.safeParse({ ...overview, projects: [{ ...project, parsingCoverage }] }).success).toBe(false);
    }
  });
  it('rejects duplicate or malformed Workflow identities and missing unknown metadata', () => {
    expect(projectOverviewResponseSchema.safeParse({ ...overview, projects: [project, project], visibleProjectCount: 2 }).success).toBe(false);
    for (const change of [{ workflowId: 'foreign' }, { title: '  ' }, { title: 'a'.repeat(161) }, { contentCounts: {} }, { parsingCoverage: undefined }]) {
      expect(projectOverviewResponseSchema.safeParse({ ...overview, projects: [{ ...project, ...change }] }).success).toBe(false);
    }
  });
  it('rejects foreign identity assertions, credentials and unsupported fact hierarchy or edges', () => {
    for (const change of [{ personRef: 'person:foreign' }, { familyRef: 'family:foreign' }, { parentWorkflowId: project.workflowId }, { size: 99 }, { token: 'private' }]) {
      expect(projectOverviewResponseSchema.safeParse({ ...overview, projects: [{ ...project, ...change }] }).success).toBe(false);
    }
    for (const change of [{ edges: [{ from: project.workflowId, to: project.workflowId }] }, { projectSizing: 'ranked' }, { container: { ...overview.container, semantics: 'knowledge_fact' } }, { scope: { familyRef: 'bad', personRef: 'person:one' } }, { protocolVersion: 2 }, { actorContext: {} }]) {
      expect(projectOverviewResponseSchema.safeParse({ ...overview, ...change }).success).toBe(false);
    }
  });
});
