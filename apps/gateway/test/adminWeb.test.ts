import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeProviderAdapter } from "@family-ai/provider-adapter-sdk";
import { buildGatewayApp } from "../src/app.js";

const token = "admin-web-bootstrap-token-with-enough-length";
const directories: string[] = [];

function databasePathFor(label: string): string {
  const directory = mkdtempSync(join(tmpdir(), `family-ai-admin-web-${label}-`));
  directories.push(directory);
  return join(directory, "gateway.sqlite");
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("development Admin Web product entry", () => {
  it("serves an explicit protected admin state machine without taking over the member root", async () => {
    const app = await buildGatewayApp({
      databaseOpenRequest: { intent: "test-create-or-existing", simulate: "migrate-create-or-existing" },
      databasePath: databasePathFor("development"),
      deviceToken: token,
      mode: "development"
    });
    try {
      const root = await app.inject({ method: "GET", url: "/" });
      expect(root.statusCode).toBe(302);
      expect(root.headers.location).toBe("/member/");

      const redirect = await app.inject({ method: "GET", url: "/admin" });
      expect(redirect.statusCode).toBe(302);
      expect(redirect.headers.location).toBe("/admin/");

      const admin = await app.inject({ method: "GET", url: "/admin/" });
      expect(admin.statusCode).toBe(200);
      expect(admin.headers["content-type"]).toContain("text/html");
      expect(admin.headers["cache-control"]).toBe("no-store");
      expect(admin.headers["content-security-policy"]).toContain("default-src 'self'");
      expect(admin.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(admin.headers["referrer-policy"]).toBe("no-referrer");
      expect(admin.headers["x-content-type-options"]).toBe("nosniff");
      expect(admin.headers["x-frame-options"]).toBe("DENY");
      expect(admin.body).toContain("Family AI 家庭管理");
      expect(admin.body).toContain('data-state="initializing"');
      expect(admin.body).toContain('data-state="create-family"');
      expect(admin.body).toContain('data-state="management"');
      expect(admin.body).toContain('data-state="recovery-required"');
      expect(admin.body).toContain("管理员登录");
      expect(admin.body).not.toContain("激活码没有时间限制");
      expect(admin.body).not.toContain('id="admin-activation-form"');
      expect(admin.body).not.toContain('autocomplete="one-time-code"');
      expect(admin.body).not.toContain("激活管理员设备");
      expect(admin.body).not.toContain(token);
      expect(admin.body).toContain('data-admin-page="members"');
      expect(admin.body).toContain('data-admin-page="workspace"');
      expect(admin.body).toContain('id="admin-overview-page"');
      expect(admin.body).toContain('class="admin-overview-grid"');
      expect(admin.body).toContain('id="admin-agents-page"');
      expect(admin.body).toContain('id="admin-devices-page"');
      expect(admin.body).not.toContain('data-admin-page="agents"');
      expect(admin.body).not.toContain('data-admin-page="devices"');
      expect(admin.body).toContain('id="admin-members-page"');
      expect(admin.body).toContain('id="admin-workspace-page"');
      expect(admin.body).toContain('id="admin-agent-monitor"');
      expect(admin.body).toContain('id="admin-agent-workspace"');
      expect(admin.body.indexOf('id="admin-agent-monitor"'))
        .toBeLessThan(admin.body.indexOf('id="admin-agent-workspace"'));
      expect(admin.body).not.toContain("Provider Session");
      expect(admin.body).not.toContain("消息正文");

      for (const [path, contentType] of [
        ["/admin/assets/admin.css", "text/css"],
        ["/admin/assets/admin.js", "text/javascript"],
        ["/admin/assets/admin-layout.js", "text/javascript"],
        ["/admin/assets/admin-entry.js", "text/javascript"],
        ["/admin/assets/admin-api.js", "text/javascript"],
        ["/admin/assets/admin-agents.js", "text/javascript"],
        ["/admin/assets/admin-workspace.js", "text/javascript"],
        ["/admin/assets/admin-pairing.js", "text/javascript"],
        ["/admin/assets/qr.js", "text/javascript"],
        ["/admin/assets/qr-v10.mjs", "text/javascript"]
      ] as const) {
        const asset = await app.inject({ method: "GET", url: path });
        expect(asset.statusCode, path).toBe(200);
        expect(asset.headers["content-type"], path).toContain(contentType);
        expect(asset.headers["cache-control"], path).toBe("no-store");
        expect(asset.headers["content-security-policy"], path).toContain("default-src 'self'");
      }
    } finally {
      await app.close();
    }
  });

  it("does not expose Admin Web routes outside development mode", async () => {
    for (const mode of ["test", "production"] as const) {
      const app = await buildGatewayApp({
      databaseOpenRequest: { intent: "test-create-or-existing", simulate: "migrate-create-or-existing" },
        databasePath: databasePathFor(mode),
        deviceToken: token,
        mode,
        ...(mode === "production" ? { providerAdapter: new FakeProviderAdapter() } : {})
      });
      try {
        for (const path of [
          "/api/v1/admin/web-mode",
          "/admin",
          "/admin/",
          "/admin/assets/admin.css",
          "/admin/assets/admin.js",
          "/admin/assets/admin-layout.js",
          "/admin/assets/admin-entry.js",
          "/admin/assets/admin-api.js",
          "/admin/assets/admin-agents.js",
          "/admin/assets/admin-workspace.js",
          "/admin/assets/admin-pairing.js",
          "/admin/assets/qr.js",
          "/admin/assets/qr-v10.mjs"
        ]) {
          expect((await app.inject({ method: "GET", url: path })).statusCode, `${mode}:${path}`)
            .toBe(404);
        }
      } finally {
        await app.close();
      }
    }
  });

  it("serves Admin Web in production only when explicitly enabled", async () => {
    const app = await buildGatewayApp({
      databaseOpenRequest: { intent: "test-create-or-existing", simulate: "migrate-create-or-existing" },
      databasePath: databasePathFor("production-enabled"),
      deviceToken: token,
      mode: "production",
      providerAdapter: new FakeProviderAdapter(),
      adminWebEnabled: true
    });
    try {
      const admin = await app.inject({ method: "GET", url: "/admin/" });
      expect(admin.statusCode).toBe(200);
      expect(admin.body).toContain("Family AI 家庭管理");
      expect(admin.body).not.toContain('id="admin-activation-form"');
      expect(admin.body).not.toContain("激活管理员设备");
      const mode = await app.inject({ method: "GET", url: "/api/v1/admin/web-mode" });
      expect(mode.statusCode).toBe(200);
      expect(mode.json()).toEqual({ mode: "production" });
      expect(admin.headers["cache-control"]).toBe("no-store");
    } finally {
      await app.close();
    }
  });
});
