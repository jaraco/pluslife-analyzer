// Checks the renderer automation against a fake DOM and a clock we control.
//
// Why this exists: automation.js drives someone else's app, whose build mangles
// every property name that is not part of its public surface -- and those names
// drift between releases. Comparing the snapshots on the `mirror` branch, the
// selected-kit property on test-view moved rt -> ot and the BLE write
// characteristic me -> be in six weeks, and the October redesign renamed six
// names this wrapper had hard-coded (bluetoothDevice, notificationCharacteristic,
// writerRoutine, broadcastConnectionStatus, _kitConfig, _lastSampleTime). Every
// one of those failed the same way: a lookup returning undefined, no throw, no
// log -- so keep-awake, the stall watchdog and every mid-test export sat inert
// while the app looked perfectly healthy. A lost test (#12) is how we found out.
//
// So these are mostly characterization tests for the seams where we touch
// upstream: that we find the controller by shape rather than by name, that the
// test-state numbers still mean what we think, that keep-awake survives a
// mid-test page reload, and that we stand off while upstream runs its own
// recovery. They are deliberately hermetic -- no Electron, no network, no dock --
// which also means they cannot tell you the app works, only that this logic does.
//
//   npm test                      # against src/automation.js
//   node test/automation.test.mjs path/to/other/automation.js
//
// Running it against an older revision is a quick way to confirm a check would
// actually have caught the regression it is named for.

import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

const target = process.argv[2]
  ? new URL(process.argv[2], `file://${process.cwd()}/`)
  : new URL('../src/automation.js', import.meta.url);
const SRC = fs.readFileSync(target, 'utf8');

// --- the fake page -------------------------------------------------------
// Only as much DOM as deepQueryAll needs: tag matching, no shadow roots, and
// nothing visible (so the button-clicking paths stay out of the way).
function makeEl(tagName, props = {}) {
  return {
    tagName: tagName.toUpperCase(),
    shadowRoot: null,
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    querySelectorAll: () => [],
    getAttribute: () => null,
    textContent: '',
    ...props,
  };
}

function run({ elements = [], app = null, clockStart = 1_700_000_000_000 } = {}) {
  let clock = clockStart;
  const keepAwakeCalls = [];
  const logs = [];
  const all = app ? [app, ...elements] : elements.slice();
  const matches = (el, sel) =>
    sel.split(',').map((s) => s.trim().toUpperCase()).includes(el.tagName);

  // Date.now() is the watchdog's only clock, so owning it lets a 20-second
  // silence pass in no time at all.
  class FakeDate extends Date {
    static now() {
      return clock;
    }
  }

  const window = {
    __PLUSLIFE_DEBUG: false,
    __PLUSLIFE_NO_CONNECT: true,
    dispatchedEvents: [],
    listeners: {},
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
    dispatchEvent(ev) {
      this.dispatchedEvents.push(ev.type);
      (this.listeners[ev.type] || []).forEach((fn) => fn(ev));
      return true;
    },
    plBridge: {
      getConfig: () => Promise.resolve({}),
      setConfig: () => Promise.resolve({}),
      testComplete: () => Promise.resolve(true),
      setKeepAwake: (on) => {
        keepAwakeCalls.push(on);
        return Promise.resolve(true);
      },
      cancelBluetoothChooser: () => Promise.resolve(true),
    },
  };

  const FakeEvent = class {
    constructor(type, opts = {}) {
      this.type = type;
      Object.assign(this, opts);
    }
  };
  const sandbox = {
    window,
    document: {
      querySelectorAll: (sel) => (sel === '*' ? [] : all.filter((e) => matches(e, sel))),
      querySelector: (sel) => all.find((e) => matches(e, sel)) || null,
    },
    console: { log: (...a) => logs.push(a.join(' ')) },
    Date: FakeDate,
    Event: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    Promise,
    setTimeout,
    clearTimeout,
    Set,
    Math,
    JSON,
    String,
    Number,
    Object,
    Array,
    TypeError,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SRC, sandbox, { filename: 'automation.js' });

  return {
    api: window.__pluslife,
    window,
    logs,
    keepAwakeCalls,
    advance: (ms) => {
      clock += ms;
    },
    // Lets the export's promise chain settle; the watchdog refuses to touch the
    // link while an export is still in flight.
    flush: () => new Promise((r) => setTimeout(r, 0)),
  };
}

// A test controller shaped the way upstream's is, using only the property names
// that have survived every rebuild so far.
const mkController = (state, over = {}) => ({
  state,
  testData: { temperatureSamples: [], samples: [] },
  kit: { name: 'SARS-CoV-2' },
  downloadJSON: () => {},
  ...over,
});

const mkChar = (properties) => ({
  properties,
  startNotifications: () => Promise.resolve(),
  stopNotifications: () => Promise.resolve(),
});

const mkApp = (over = {}) => makeEl('pluslife-app', { pluslife: null, _state: 2, ...over });

// --- the runner ----------------------------------------------------------
const results = [];
const pending = [];
const check = (name, fn) => {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      pending.push(
        r.then(
          () => results.push(['PASS', name]),
          (e) => results.push(['FAIL', `${name} -- ${e.message}`]),
        ),
      );
    } else {
      results.push(['PASS', name]);
    }
  } catch (e) {
    results.push(['FAIL', `${name} -- ${e.message}`]);
  }
};

// --- finding the controller ---------------------------------------------
check('controller is found on test-view', () => {
  const h = run({ elements: [makeEl('test-view', { data: mkController(2) })], app: mkApp() });
  h.api.tick();
  assert.deepStrictEqual(h.keepAwakeCalls, [true]);
});

check('controller is found on pm005-test-view too', () => {
  const h = run({ elements: [makeEl('pm005-test-view', { data: mkController(2) })], app: mkApp() });
  h.api.tick();
  assert.deepStrictEqual(h.keepAwakeCalls, [true], 'PM005 docks get their own element');
});

check('an element whose .data is not a controller is ignored', () => {
  const h = run({ elements: [makeEl('test-view', { data: { nope: 1 } })], app: mkApp() });
  h.api.tick();
  assert.deepStrictEqual(h.keepAwakeCalls, []);
});

// --- keep-awake ----------------------------------------------------------
// 0=UNINITIALIZED 1=IDLE 2=TESTING 3=DONE 4=BLOCKED_ALREADY_TESTING
// 5=BLOCKED_NOT_READY 6=RESUMING. A test is in progress for 2, 4, 5 and 6.
for (const [state, awake] of [
  [0, false],
  [1, false],
  [2, true],
  [3, false],
  [4, true],
  [5, true],
  [6, true],
]) {
  check(`keep-awake is ${awake ? 'held' : 'released'} in test state ${state}`, () => {
    const h = run({ elements: [makeEl('test-view', { data: mkController(state) })], app: mkApp() });
    h.api.tick();
    assert.deepStrictEqual(h.keepAwakeCalls, awake ? [true] : []);
  });
}

check('keep-awake survives the controller vanishing mid-test, then gives up (#12)', () => {
  const tv = makeEl('test-view', { data: mkController(2) });
  const h = run({ elements: [tv], app: mkApp() });
  h.api.tick();
  assert.deepStrictEqual(h.keepAwakeCalls, [true], 'held while testing');
  tv.data = null; // the service worker reloaded the page out from under us
  h.api.tick();
  assert.deepStrictEqual(h.keepAwakeCalls, [true], 'still held through the grace period');
  h.advance(95_000);
  h.api.tick();
  assert.deepStrictEqual(h.keepAwakeCalls, [true, false], 'released once it stops coming back');
});

check('a finished test releases keep-awake at once, with no grace', () => {
  const c = mkController(2);
  const h = run({ elements: [makeEl('test-view', { data: c })], app: mkApp() });
  h.api.tick();
  c.state = 3; // DONE
  h.api.tick();
  assert.deepStrictEqual(h.keepAwakeCalls, [true, false]);
});

// --- living with upstream's own machinery -------------------------------
check('the page is marked in use, so a new release cannot reload it mid-test (#12)', () => {
  const h = run({ app: mkApp({ _state: 0 }) });
  assert.ok(
    h.window.dispatchedEvents.includes('pointerdown'),
    `expected a pointerdown, got ${JSON.stringify(h.window.dispatchedEvents)}`,
  );
});

check("upstream's recovery signal is subscribed to", () => {
  let cb = null;
  const pluslife = { subscribeRecovery: (fn) => ((cb = fn), {}), connected: () => true, isConnected: true };
  const h = run({ app: mkApp({ pluslife }) });
  h.api.tick();
  assert.strictEqual(typeof cb, 'function');
  cb(true);
  assert.ok(h.logs.some((l) => /upstream recovery started/.test(l)));
});

check('we stand off while upstream is recovering, rather than cancelling it (#12)', () => {
  let cb = null;
  const pluslife = { subscribeRecovery: (fn) => ((cb = fn), {}), connected: () => true, isConnected: true };
  const app = mkApp({ pluslife, _state: 5 });
  const h = run({ app });
  h.api.tick();
  cb(true);
  h.advance(60_000); // twice our own reconnect timeout
  h.api.tick();
  assert.strictEqual(app._state, 5, 'must not have been forced to Connection lost');
});

check('a reconnect wedged with no upstream recovery is still forced', () => {
  const app = mkApp({ pluslife: { connected: () => true, isConnected: true }, _state: 5 });
  const h = run({ app });
  h.api.tick();
  h.advance(60_000);
  h.api.tick();
  assert.strictEqual(app._state, 3);
});

// --- the stall watchdog --------------------------------------------------
check('a static data fingerprint for 20s is treated as a stall', () => {
  const c = mkController(2);
  c.testData.temperatureSamples.push({ time: new Date(1), temp: 60 });
  const h = run({ elements: [makeEl('test-view', { data: c })], app: mkApp() });
  h.api.tick();
  h.advance(25_000);
  h.api.tick();
  // \b matters: "automation installed" contains the substring "stalled".
  assert.ok(
    h.logs.some((l) => /\bstalled: no data for 2[0-9]s/.test(l)),
    `expected a stall, got: ${h.logs.join(' | ')}`,
  );
});

check('a burst of reaction samples counts as life, even with no new temperature', () => {
  const c = mkController(2);
  c.testData.temperatureSamples.push({ time: new Date(1), temp: 60 });
  const h = run({ elements: [makeEl('test-view', { data: c })], app: mkApp() });
  h.api.tick();
  h.advance(15_000);
  c.testData.samples.push({ n: 1 });
  h.api.tick();
  h.advance(15_000);
  h.api.tick();
  assert.ok(!h.logs.some((l) => /\bstalled/.test(l)), `must not stall, got: ${h.logs.join(' | ')}`);
});

check('a wedged disconnect is driven to the lost-link state', () => {
  const c = mkController(2);
  c.testData.temperatureSamples.push({ time: new Date(1), temp: 60 });
  const routine = {
    stopped: false,
    stop() {
      this.stopped = true;
      return Promise.resolve();
    },
  };
  let gattDisconnected = false;
  const pluslife = {
    someRoutine: routine,
    someDevice: { gatt: { disconnect: () => (gattDisconnected = true) } },
    isConnected: true,
    connected() {
      return this.isConnected;
    },
    disconnect: () => new Promise(() => {}), // wedged forever, as upstream's can be
  };
  const app = mkApp({ pluslife });
  const h = run({ elements: [makeEl('test-view', { data: c })], app });
  h.api.tick();
  h.advance(25_000);
  h.api.tick(); // stall detected, data salvaged
  return h.flush().then(() => {
    h.advance(50_000);
    h.api.tick(); // the link is dropped and a deadline set
    assert.ok(gattDisconnected, 'the peripheral should have been released');
    h.advance(6_000);
    h.api.tick(); // the deadline fires
    assert.strictEqual(pluslife.isConnected, false, 'transport marked disconnected');
    assert.strictEqual(app._state, 3, 'app shows Connection lost');
    assert.ok(routine.stopped, 'the orphaned interval routine was stopped');
  });
});

// --- exporting -----------------------------------------------------------
check('a mid-test export reaches upstream downloadJSON()', () => {
  const c = mkController(2);
  c.testData.temperatureSamples.push({ time: new Date(1), temp: 60 });
  c.testData.samples.push({ n: 1 });
  let downloaded = false;
  c.downloadJSON = () => (downloaded = true);
  const h = run({ elements: [makeEl('test-view', { data: c })], app: mkApp() });
  return h.api.saveNow().then((r) => {
    assert.strictEqual(r.ok, true, `export should succeed, got ${JSON.stringify(r)}`);
    assert.ok(downloaded);
  });
});

check('an export with nothing collected yet is refused, not attempted', () => {
  const h = run({ elements: [makeEl('test-view', { data: mkController(2) })], app: mkApp() });
  return h.api.saveNow().then((r) => assert.strictEqual(r.ok, false));
});

check('the stall simulator stops the notify characteristic, not the write one', () => {
  let stopped = null;
  const notifyChar = mkChar({ notify: true, write: false });
  const writeChar = mkChar({ notify: false, write: true });
  notifyChar.stopNotifications = () => ((stopped = 'notify'), Promise.resolve());
  writeChar.stopNotifications = () => ((stopped = 'write'), Promise.resolve());
  // write characteristic first, so a shape-only match would pick the wrong one
  const pluslife = { w: writeChar, n: notifyChar, connected: () => true, isConnected: true };
  const h = run({ app: mkApp({ pluslife }) });
  return h.api.simulateStall().then((r) => {
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(stopped, 'notify');
  });
});

// --- report --------------------------------------------------------------
await Promise.all(pending);
const failed = results.filter(([s]) => s === 'FAIL');
for (const [status, name] of results) console.log(`  ${status}  ${name}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
