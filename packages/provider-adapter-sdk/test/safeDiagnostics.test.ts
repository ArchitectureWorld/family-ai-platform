import { spawn } from "node:child_process";

import { expect, it } from "vitest";

it("survives an asynchronously broken diagnostic pipe", async () => {
  const modulePath = new URL("../dist/safeDiagnostics.js", import.meta.url).href;
  const script = `import { writeBrokerDiagnostic } from ${JSON.stringify(modulePath)};
    setTimeout(() => { writeBrokerDiagnostic({event:"broker_dispatch",traceId:"trace:"+"a".repeat(32),elapsedMs:0,budgetMs:1000}); }, 100);
    setTimeout(() => console.log("alive"), 250);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.destroy();
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  const code = await new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("exit", resolve); });
  expect(code).toBe(0);
  expect(output.trim()).toBe("alive");
});
