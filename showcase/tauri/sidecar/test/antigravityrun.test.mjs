// Antigravity wired as a background / subagent engine: real worker (agentrun.mjs) + AntigravityAgent (antigravity.mjs)
// + agents.mjs + newsDesk + liveCall/liveBrain, driven by a fake `agy` CLI (test/fakeagy.mjs).
// Covers native finish synthesis (answers and files), Gemini Live delegation + spoken result announcement,
// allowActions toggle mid-run + steering resume, error propagation, stop cleanup, and sidekick/panel wiring. Run: npm test
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-agyrun-')));
process.env.HOME = process.env.USERPROFILE = tmp;
process.env.JARVIS_DATA_DIR = path.join(tmp, 'data');
process.env.FAKE_AGY_LOG = path.join(tmp, 'agy.log');
process.env.ANTIGRAVITY_TEST_LEAK = 'must-be-stripped';
delete process.env.JARVIS_FAKE_AGENT;

const fake = fileURLToPath(new URL('./fakeagy.mjs', import.meta.url));
const agy = { bin: process.execPath, args: [fake] };
const { agentsRoot, createAgents, newsDesk } = await import('../agents.mjs');
const { checkOpen, checkRead, checkWrite } = await import('../safety.mjs');
const { READONLY_SETTINGS, agyModels, probeAgy } = await import('../antigravity.mjs');
const { activeCrew, findSubagent } = await import('../subagents.mjs');
const { parseSpec } = await import('../route.mjs');
const { createLiveBrain } = await import('../livebrain.mjs');
const { createLiveCall } = await import('../livecall.mjs');

const st = await probeAgy(agy);
assert.equal(st.ok, true);
assert.equal(st.version, '1.5.24');
assert.deepEqual(st.models.map((m) => m.id), ['gemini-4-carbon-high', 'gemini-4-carbon-low', 'claude-opus-5-5-high']);

const crewCfg = { scout: 'antigravity:gemini-4-carbon-low', builder: 'antigravity:gemini-4-carbon-high', writer: 'antigravity:not-real' };
const crewRunnable = (state) => (p, id) => (p === 'antigravity' ? state.ok && agyModels(state).some((m) => m.id === id) : false);
const crew = activeCrew(crewCfg, crewRunnable(st));
assert.deepEqual(crew.map((s) => [s.id, s.spec.spec, s.slot]), [
  ['scout', 'antigravity:gemini-4-carbon-low', 'sub_scout'],
  ['builder', 'antigravity:gemini-4-carbon-high', 'sub_builder'],
], 'known Antigravity models join the crew; unknown ones do not');

let modelOverride = null;
const events = [];
let onEnd = null;
const mgr = createAgents({
  fork, root: agentsRoot(), userName: 'Eduardo', home: tmp,
  runner: fileURLToPath(new URL('../agentrun.mjs', import.meta.url)),
  safety: { checkRead, checkWrite, checkOpen },
  config: {
    model: async (o) => {
      const spec = modelOverride ?? o?.spec ?? 'antigravity:gemini-4-carbon-low';
      const parsed = parseSpec(spec);
      return { provider: 'antigravity', model: parsed.model, route: 'antigravity', agy, budget: 400_000 };
    },
    subagent: (name) => {
      const s = findSubagent(name, crew);
      return s ? { id: s.id, label: s.label, type: s.type, role: s.role, spec: s.spec.spec, slot: s.slot } : null;
    },
    creds: async () => ({}), allowActions: () => true, image: () => null, open: async () => {}, reveal: async () => {},
  },
  ui: ({ e }) => { events.push(e); if (['done', 'fail', 'gone'].includes(e.type)) onEnd?.(e); },
});
const ended = () => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`no result in 20 s: ${JSON.stringify(events.map((e) => e.type))}`)), 20_000);
  onEnd = (e) => { clearTimeout(t); onEnd = null; resolve(e); };
});
const agyLog = () => fs.readFileSync(process.env.FAKE_AGY_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const until = async (fn, ms = 5000) => {
  for (const t0 = Date.now(); !fn();) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

// 1. Gemini Live dispatches Scout on Antigravity; Antigravity runs natively (no MCP finish tool) -> synthesized finish
//    ignores pre-tool narration, keeps final answer + URL place, and newsDesk pushes it into liveCall.news()!
{
  const sessions = [];
  const connect = async (params) => {
    const sent = [];
    const s = {
      params, sent, closed: false,
      sendRealtimeInput: (m) => sent.push({ realtime: m }),
      sendClientContent: (m) => sent.push({ content: m }),
      sendToolResponse: (m) => sent.push({ tool: m }),
      close() { s.closed = true; },
      server: (msg) => params.callbacks.onmessage(msg),
    };
    sessions.push(s);
    return s;
  };
  const liveCall = createLiveCall({
    makeBrain: async (emit) => createLiveBrain({ emit, connect, key: 'k', tools: mgr.tools, system: () => 'You are Jarvis.' }),
    ui: () => {}, send: () => {}, ask: async () => null, toClassic: () => {},
  });
  await liveCall.toggle();
  await until(() => sessions.length === 1);
  const sess = sessions[0];

  const done = ended();
  sess.server({ toolCall: { functionCalls: [{ id: 'c1', name: 'send_agent', args: { subagent: 'scout', title: 'AI news check', brief: 'Check latest Google AI Ultra releases.' } }] } });
  await until(() => sess.sent.some((m) => m.tool?.functionResponses?.some((r) => r.id === 'c1')));
  const resp = sess.sent.flatMap((m) => m.tool?.functionResponses ?? []).find((r) => r.id === 'c1');
  assert.match(resp.response.output, /Started Scout as a\w+ "AI news check"/);

  const end = await done;
  assert.equal(end.type, 'done', end.agent.reason);
  assert.ok(events.some((e) => e.type === 'update' && e.agent.step === 'Searching recent AI releases'), 'onPlan focus reached the corner row');
  assert.ok(events.some((e) => e.type === 'update' && e.agent.tool === 'lens'), 'search_web mapped to lens glyph');
  assert.equal(end.agent.result.outcome, 'Gemini 4 Carbon is live on Google AI Ultra.');
  assert.deepEqual(end.agent.result.place, { kind: 'url', name: 'deepmind.google' });
  const saved = JSON.parse(fs.readFileSync(path.join(mgr.get(end.agent.id).dir, '.agent.json'), 'utf8'));
  assert.match(saved.result.report, /Gemini 4 Carbon is live on Google AI Ultra/);
  assert.ok(!saved.result.report.includes('Let me search the web'), 'pre-tool narration is excluded from final report');
  assert.deepEqual(saved.tokens, { in: 1200, out: 52 });

  const log = agyLog();
  assert.equal(log[0].hasAgyEnv, false, 'parent ANTIGRAVITY_* env vars stripped');
  assert.ok(log[0].argv.includes('--dangerously-skip-permissions'), 'allowActions=true passes execute mode');
  assert.equal(log[0].argv[log[0].argv.indexOf('--model') + 1], 'gemini-4-carbon-low');
  assert.match(log[0].input, /You are the Scout/);
  assert.ok(!/call plan with one short line/.test(log[0].input), 'native prompt omits MCP-only plan instruction');

  // News desk (even with NO Classic provider signed in — liveCall.open alone is enough!) announces result into Gemini Live.
  let clock = 0;
  const desk = newsDesk({
    gates: () => ({ voice: liveCall.busy() }),
    news: () => mgr.news(), markTold: (ids) => mgr.markTold(ids), userName: 'Eduardo', now: () => clock,
    enqueue: (text, ids) => { if (liveCall.news(text)) desk.started(ids); },
    say: () => assert.fail('Live call open: must deliver to liveCall.news, not fallback say'),
    signedIn: () => liveCall.open,
  });
  sess.server({ serverContent: { turnComplete: true } });
  desk.tick();
  clock += 2000;
  assert.equal(desk.tick(), 'turn');
  const notes = sess.sent.filter((m) => m.realtime?.text).map((m) => m.realtime.text);
  assert.ok(notes.some((t) => t.includes('AI news check') && t.includes('Gemini 4 Carbon is live on Google AI Ultra')), `Live call received Antigravity answer: ${JSON.stringify(notes)}`);
  liveCall.hangUp('esc');
}

// 2. Builder (maker, returns: 'files') with deliver_to: creates files/index.html natively, synthesized finish includes it and delivers a copy.
{
  fs.rmSync(process.env.FAKE_AGY_LOG);
  const desktop = path.join(tmp, 'Desktop');
  fs.mkdirSync(desktop, { recursive: true });
  const done = ended();
  const a = await mgr.start({ subagent: 'builder', title: 'Dog site', brief: 'Build a page.', deliver_to: '~/Desktop' });
  const end = await done;
  assert.equal(end.type, 'done', end.agent.reason);
  assert.equal(end.agent.result.outcome, 'Built the landing page in files/index.html.');
  assert.deepEqual(end.agent.result.files.map((f) => f.rel), ['files/index.html']);
  assert.equal(fs.readFileSync(path.join(a.dir, 'files', 'index.html'), 'utf8'), '<h1>Built by Antigravity</h1>\n');
  assert.equal(fs.readFileSync(path.join(desktop, 'index.html'), 'utf8'), '<h1>Built by Antigravity</h1>\n', 'delivered copy landed on Desktop');
}

// 3. Steering + allowActions toggled off mid-run: turn 1 runs with --dangerously-skip-permissions, turn 2 resumes
//    --conversation and switches to read-only --settings deny rules!
{
  fs.rmSync(process.env.FAKE_AGY_LOG);
  modelOverride = 'antigravity:agy-twoturn';
  process.env.FAKE_AGY_GO = path.join(tmp, 'go');
  const done = ended();
  const a = await mgr.start({ type: 'maker', title: 'Two turns', brief: 'Start work.' });
  await until(() => events.some((e) => e.type === 'update' && e.agent.id === a.id && e.agent.step === 'First Antigravity turn'));
  const steerMsg = await mgr.steer(a.id, 'Stop editing and summarize only');
  assert.match(steerMsg, /after its current turn/, 'Antigravity steers after current turn');
  mgr.setAllow(false);
  await new Promise((r) => setTimeout(r, 150));
  fs.writeFileSync(process.env.FAKE_AGY_GO, '');
  const end = await done;
  assert.equal(end.type, 'done', end.agent.reason);
  assert.equal(end.agent.result.outcome, 'Turn two respected the steer in read-only mode.');
  const runs = agyLog();
  assert.equal(runs.length, 2, 'two agy turns');
  assert.ok(runs[0].argv.includes('--dangerously-skip-permissions'), 'turn 1 allowed writes');
  assert.ok(!runs[1].argv.includes('--dangerously-skip-permissions'), 'turn 2 revoked auto-approve after setAllow(false)');
  assert.equal(runs[1].argv[runs[1].argv.indexOf('--settings') + 1], READONLY_SETTINGS, 'turn 2 enforced read-only settings');
  assert.equal(runs[1].argv[runs[1].argv.indexOf('--conversation') + 1], 'conv-agy-1001', 'turn 2 resumed same conversation');
  assert.match(runs[1].input, /Stop editing and summarize only/);
  mgr.setAllow(true);
  delete process.env.FAKE_AGY_GO;
  modelOverride = null;
}

// 4. Unsupported model: fails cleanly with user-facing guidance naming the Subagents page.
{
  fs.rmSync(process.env.FAKE_AGY_LOG);
  modelOverride = 'antigravity:agy-nope';
  const done = ended();
  await mgr.start({ type: 'researcher', title: 'Bad model', brief: 'Try a bad model.' });
  const end = await done;
  assert.equal(end.type, 'fail');
  assert.match(end.agent.reason, /Antigravity can't use the model agy-nope on this account/);
  assert.match(end.agent.reason, /Subagents page/);
  modelOverride = null;
}

// 5. Stop: ends as stopped and kills the underlying `agy` child process (no orphan).
{
  fs.rmSync(process.env.FAKE_AGY_LOG);
  modelOverride = 'antigravity:agy-slow';
  const done = ended();
  const c = await mgr.start({ type: 'researcher', title: 'Slow task', brief: 'Take a while.' });
  await until(() => events.some((e) => e.type === 'update' && e.agent.id === c.id && e.agent.step === 'Running deep Antigravity task'));
  const { pid } = agyLog()[0];
  mgr.stop(c.id);
  const end = await done;
  assert.equal(end.type, 'gone');
  assert.equal(JSON.parse(fs.readFileSync(path.join(c.dir, '.agent.json'), 'utf8')).state, 'stopped');
  if (process.platform !== 'win32') {
    await new Promise((r) => setTimeout(r, 400));
    assert.throws(() => process.kill(pid, 0), 'the agy process exited with the stopped agent');
  }
  modelOverride = null;
}

// 6. Smart project + existing Antigravity chat pass-through: workdir -> cwd, conversation_id -> --conversation,
//    plus metadata in .agent.json & agent_report, missing-dir fallback, and safety block on ~/.ssh.
{
  fs.rmSync(process.env.FAKE_AGY_LOG);
  const projectRepo = path.join(tmp, 'repos', 'glow-ai');
  fs.mkdirSync(projectRepo, { recursive: true });
  const existingConv = 'c0ffee11-2222-4333-8444-555566667777';
  const done = ended();
  const a = await mgr.start({
    type: 'researcher',
    title: 'Resume Glow chat',
    brief: 'Check latest auth handler in Glow.',
    project: 'glow-ai',
    workdir: projectRepo,
    conversation_id: existingConv,
  });
  const end = await done;
  assert.equal(end.type, 'done', end.agent.reason);
  assert.equal(end.agent.project, 'glow-ai', 'public agent metadata records project');
  assert.equal(end.agent.workdir, projectRepo, 'public agent metadata records workdir');
  assert.equal(end.agent.conversationId, existingConv, 'public agent metadata records conversationId');

  const runs = agyLog();
  assert.equal(runs.length, 1);
  assert.equal(fs.realpathSync.native(runs[0].cwd), fs.realpathSync.native(projectRepo), 'agy ran inside project workdir');
  assert.equal(runs[0].argv[runs[0].argv.indexOf('--conversation') + 1], existingConv, 'agy received --conversation <id>');
  assert.equal(runs[0].argv[runs[0].argv.indexOf('--add-dir') + 1], a.dir, 'agy also got agent folder via --add-dir');

  const saved = JSON.parse(fs.readFileSync(path.join(a.dir, '.agent.json'), 'utf8'));
  assert.equal(saved.project, 'glow-ai');
  assert.equal(saved.workdir, projectRepo);
  assert.equal(saved.conversationId, existingConv);

  const rep = await mgr.report(a.id);
  assert.match(rep, /project: glow-ai/, 'agent_report shows project');
  assert.match(rep, new RegExp(existingConv), 'agent_report shows conversationId');

  // Non-existent workdir falls back cleanly to agent's own folder.
  fs.rmSync(process.env.FAKE_AGY_LOG);
  const doneFb = ended();
  const fb = await mgr.start({
    type: 'researcher',
    title: 'Fallback dir',
    brief: 'Verify fallback.',
    project: 'missing-proj',
    workdir: path.join(tmp, 'does-not-exist'),
  });
  const endFb = await doneFb;
  assert.equal(endFb.type, 'done', endFb.agent.reason);
  assert.equal(fs.realpathSync.native(agyLog()[0].cwd), fs.realpathSync.native(fb.dir), 'invalid workdir falls back to agent dir');

  // Blocked sensitive directory is refused by safety.mjs.
  const sshDir = path.join(tmp, '.ssh');
  fs.mkdirSync(sshDir, { recursive: true });
  await assert.rejects(
    () => mgr.start({ type: 'researcher', title: 'Blocked dir', brief: 'Nope.', workdir: sshDir }),
    /Can't work in/,
    'sensitive workdir blocked by safety',
  );
}

// 7. Static wiring checks on sidekick.mjs and panel.js (sidekick runs at import).
{
  const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const panel = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');
  assert.match(side, /^refreshAgy\(\);/m, 'Antigravity is checked at startup');
  assert.match(side, /panel_open[\s\S]*refreshAgy\(\);/, 'Antigravity is re-checked on panel_open');
  assert.match(side, /antigravity: \{ \.\.\.agyState, models: agyModels\(agyState\) \}/, 'panelState exposes Antigravity models');
  assert.match(side, /signedIn: \(\) => liveCall\.open \|\|/, 'newsDesk delivers to open Live call even without Classic sign-in');
  assert.match(side, /if \(want\?\.provider === 'antigravity'\)/, 'agentModel handles Antigravity route');
  // Ensure agentModel handles antigravity before Classic ensureModel() check.
  const am = side.slice(side.indexOf('async function agentModel('), side.indexOf('let agentRoute = null;'));
  assert.ok(am.indexOf("want?.provider === 'antigravity'") < am.indexOf('ensureModel()'), 'Antigravity subagents work without a Classic provider');
  // Classic chat routing must stay on runnableSpec (never switching Classic chat itself to antigravity).
  const rft = side.slice(side.indexOf('function routeForTurn('), side.indexOf('function noteTool('));
  assert.match(rft, /pickHeavy\(jobKinds\(t\), config\.heavy, runnableSpec\)/, 'Classic chat never routes to CLI-only Antigravity');
  // Panel UI exposes Antigravity in Subagents and Hybrid -> Background agents.
  assert.match(panel, /const antigravityOptgroup =/, 'panel renders Antigravity optgroup');
  assert.match(panel, /value: `antigravity:\$\{m\.id\}`/, 'panel uses antigravity:<id> values');
  assert.match(panel, /j\.kind === 'agents' && sa[\s\S]*antigravityOptgroup/, 'Hybrid Background agents slot offers Antigravity');
  assert.match(panel, /!sa\.antigravity\?\.ok/, 'Subagents tab shows when Antigravity is available');
}

mgr.stopAll();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('antigravity run tests: passed');
