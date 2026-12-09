import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { addClient, prepareTrialFolder } from "../../scripts/runner-trial-start.mjs";
import { loadConfig } from "../../src/core/config.mjs";
import { loadTherapyProtocol } from "../../src/protocol/therapy-protocol.mjs";
import { createProviders } from "../../src/providers/factory.mjs";
import { TRIAL_FOLDER_LOCK_FILE } from "../../src/runner-trial/folder-lock.mjs";
import { cutRuleParts } from "../../src/runner-trial/rule-parts.mjs";
import { validateRunnerTrialSettings } from "../../src/runner-trial/settings.mjs";
import { createRunnerTrialController } from "../../src/runner-trial/trial-controller.mjs";
import { createInnerSignalServer } from "../../src/server/create-server.mjs";
import { listenInnerSignalLoopback } from "../../src/server/listen-loopback.mjs";
import { createPrivateCaseAccessService, loadDevelopmentPrivateCaseProviders } from "../../src/storage/private-case-access.mjs";

const parts = cutRuleParts(loadTherapyProtocol({ boxGuidance: true }));

export async function leaveEndedProcessLock(home) {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(child, "exit");
  const file = path.join(home, TRIAL_FOLDER_LOCK_FILE);
  const text = `${child.pid} 00000000-0000-4000-8000-000000000000\n`;
  await fs.writeFile(file, text, { mode: 0o600, flag: "wx" });
  return { file, text };
}

export async function runnerPeopleServer(t, { labels = [], evidence = false, reader, beforeStart, enabled = true, launcher = null, loopback = false, runnerPeopleWrites = null } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "inner-signal-people-"));
  let credentials, trial;
  const listeners = [];
  const closeListeners = async () => { await Promise.all(listeners.map((close) => close())); };
  t.after(async () => {
    await closeListeners();
    await trial?.flushLogs();
    await credentials?.close();
    await fs.rm(home, { recursive: true, force: true });
  });

  await prepareTrialFolder({ home, provider: "codex" });
  for (const label of labels) await addClient({ home, label });
  const prepared = await prepareTrialFolder({ home, provider: "codex" });
  const caseId = prepared.caseId;
  await beforeStart?.({ home, prepared });
  credentials = await loadDevelopmentPrivateCaseProviders(prepared.credentialsPath);
  const service = createPrivateCaseAccessService({
    rootDir: credentials.rootDir, authorizationProvider: credentials.authorizationProvider,
    keyProvider: credentials.keyProvider, allowDevelopmentFileProvider: true
  });
  const privateAuthContext = { bearerToken: prepared.token };
  const privateCaseAuthContexts = new Map(Object.entries(prepared.clientTokens).map(([id, token]) => [id, { bearerToken: token }]));
  const loadOwner = () => service.loadPrivateRuntimeCase(caseId, privateAuthContext);
  const config = loadConfig({
    mode: "mock", ledgerMode: "off", devAutomationEnabled: false, runnerTrialEnabled: enabled,
    runnerTrialCaseId: caseId, runnerTrialDir: home, runnerTrialSettingsPath: null,
    runnerClaudeConfigDir: null, runnerRulesRoot: null, responseEvidenceEnforced: evidence
  });
  if (enabled) {
    trial = createRunnerTrialController({
      privateCaseSource: service, config, clientCaseIds: [...privateCaseAuthContexts.keys()],
      settings: validateRunnerTrialSettings({ writerMode: "whole", checkerMode: "whole" }), parts,
      workerFor: (role) => ({
        async call(request) {
          if (role !== "R1" || !reader) throw Object.assign(new Error("Synthetic worker refusal."), { code: "REFUSED" });
          const value = await reader(request, loadOwner);
          return { value, receipt: { provider: "fake", model: "fake", session_id: "fake-R1" } };
        }
      })
    });
  }
  async function addListener() {
    const options = {
      config, providers: createProviders(config), privateCaseAccessService: service,
      privateAuthContext, privateCaseAuthContexts, privateTherapyController: trial?.controller,
      runnerTrialEvents: trial?.events, runnerLauncher: launcher, runnerPeopleWrites
    };
    let base;
    if (loopback) {
      const listener = await listenInnerSignalLoopback({ ...options, port: 0 });
      listeners.push(listener.close);
      base = listener.ipv4Url;
    } else {
      const server = createInnerSignalServer(options);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      listeners.push(() => new Promise((resolve) => server.close(resolve)));
      base = `http://127.0.0.1:${server.address().port}`;
    }
    const request = (route, body, signal) => fetch(`${base}${route}`, body === undefined ? { headers: { origin: base }, signal } : {
      method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify(body), signal
    });
    return { base, request };
  }
  return { home, caseId, ...(await addListener()), addListener, closeListeners, loadOwner };
}
