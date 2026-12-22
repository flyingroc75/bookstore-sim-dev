const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

// Run the shipped inline script, with rendering/audio/timers stubbed. Game
// functions and event handlers are not copied or rewritten for these tests.
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function boot(storage = new Map()) {
  const elements = new Map(), listeners = new Map(), timers = new Map();
  let timerId = 0;
  const noop = () => {};
  const drawing = new Proxy({}, {
    get: (object, key) => key in object ? object[key] : key === 'measureText'
      ? () => ({ width: 20 }) : key === 'createLinearGradient' || key === 'createRadialGradient'
        ? () => ({ addColorStop: noop }) : noop,
    set: (object, key, value) => { object[key] = value; return true; }
  });
  const element = id => {
    if (!elements.has(id)) {
      const handlers = new Map();
      elements.set(id, {
        id, style: { display: 'none' }, dataset: {}, textContent: '', innerHTML: '',
        disabled: false, value: '10', max: '100', clientWidth: 300, offsetWidth: 300,
        classList: { add: noop, remove: noop },
        addEventListener(type, callback) {
          if (!handlers.has(type)) handlers.set(type, []);
          handlers.get(type).push(callback);
        },
        fire(type = 'click', event = {}) { for (const callback of handlers.get(type) || []) callback(event); },
        getContext: () => drawing,
        getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, width: 960, height: 600 }),
        querySelector: () => null
      });
    }
    return elements.get(id);
  };
  const context = vm.createContext({
    document: { getElementById: element, querySelectorAll: () => [] }, window: {},
    Path2D: class {}, performance: { now: () => 0 }, requestAnimationFrame: noop,
    setTimeout(callback) { timers.set(++timerId, callback); return timerId; },
    clearTimeout: id => timers.delete(id), setInterval: () => 0, clearInterval: noop,
    addEventListener(type, callback) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(callback);
    },
    removeEventListener: noop,
    localStorage: { getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) }
  });
  vm.runInContext(script, context, { filename: 'index.html' });
  return {
    storage, element,
    run: code => vm.runInContext(code, context),
    read: code => JSON.parse(vm.runInContext(`JSON.stringify(${code})`, context)),
    fire(type, event = {}) { for (const callback of listeners.get(type) || []) callback(event); }
  };
}

test('night-market refresh restores a complete checkpoint and advances only once', () => {
  const game = boot();
  game.run(`
    titleOpen = false; day = 3; coins = 500; running = true; saveRunSnapshot();
    coins = 80; reputation = 44; goodwill = 2; goodwillProgress = 3;
    shelfStock.green = [{ id: 201, genre: 'green', cost: 20, sellPrice: 25 }];
    carry = [{ id: 202, genre: 'purple', cost: 15, sellPrice: 30 }];
    stats = freshStats(); stats.sold = 5; stats.wagesPaid = 50; stats.rentPaid = 300;
    upgrades.checker = true; upgrades.supplier = true;
    marketingTonight = true; wonRun = true; catGiftDay = 3;
    dayT = DAY_LEN; running = false; over = true;
  `);
  game.element('restartBtn').fire();
  const saved = game.read('loadRunSnapshot()');
  assert.equal(saved.phase, 'night-market');
  assert.equal(saved.coins, 80);
  assert.equal(saved.shelfStock.green[0].id, 201);
  assert.equal(saved.carry[0].id, 202);
  assert.equal(saved.stats.rentPaid, 300);
  assert.equal(saved.stats.wagesPaid, 50);
  assert.equal(saved.wonRun, true);

  const resumed = boot(game.storage);
  resumed.run('setupTitleButtons()');
  assert.equal(resumed.element('continueBtn').textContent, 'Continue — Night market (Day 3)');
  resumed.element('continueBtn').fire();
  assert.deepEqual(resumed.read('[day, coins, running, over, dayT === DAY_LEN, marketingTonight, wonRun]'),
    [3, 80, false, true, true, true, true]);
  assert.equal(resumed.element('upgradesPanel').style.display, 'flex');
  assert.equal(resumed.element('wagePanel').style.display, 'none');
  assert.equal(resumed.element('rentPanel').style.display, 'none');
  assert.equal(resumed.read('stats.rentPaid'), 300);
  assert.equal(resumed.read('carry[0].id'), 202);
  assert.equal(resumed.read('shelfStock.green.filter(Boolean)[0].id'), 201);
  assert.equal(resumed.run("upState(upById('marketing'))"), 'done');

  resumed.element('nextDayBtn').fire();
  assert.deepEqual(resumed.read('[day, coins, running, over, dayT, marketingActive, stats.rentPaid, stats.wagesPaid]'),
    [4, 80, true, false, 0, true, 0, 0]);
  assert.equal(resumed.read('loadRunSnapshot().phase'), 'morning');
  resumed.element('nextDayBtn').fire();
  assert.equal(resumed.run('day'), 4);
});

test('legacy morning checkpoints still resume at the beginning of the day', () => {
  const game = boot();
  game.run(`day = 2; coins = 123; saveRunSnapshot();
    const legacy = loadRunSnapshot(); delete legacy.phase; delete legacy.marketingTonight;
    localStorage.setItem(RUN_KEY, JSON.stringify(legacy));`);
  const resumed = boot(game.storage);
  resumed.element('continueBtn').fire();
  assert.deepEqual(resumed.read('[day, coins, dayT, running, over, marketingTonight]'), [2, 123, 0, true, false, false]);
  assert.equal(resumed.element('upgradesPanel').style.display, 'none');
});

function upgradeClick(game, id, action) {
  const button = { dataset: { up: id, act: action }, disabled: false };
  game.element('upCards').fire('click', { target: { closest: selector => selector === 'button[data-up]' ? button : null } });
}

test('market unlocks and purchases retain closing inventory after a reload', () => {
  const game = boot();
  game.run(`titleOpen = false; day = 3; coins = 200; saveRunSnapshot();
    coins = 120; shards = 5; running = false; over = true;
    stats.rentPaid = 300; shelfStock.green = [{ id: 301, genre: 'green', cost: 10, sellPrice: 30 }];`);
  game.element('restartBtn').fire();
  upgradeClick(game, 'appraisal', 'unlock');
  upgradeClick(game, 'appraisal', 'buy');
  const resumed = boot(game.storage);
  resumed.element('continueBtn').fire();
  assert.deepEqual(resumed.read('[coins, shards, upgrades.appraisal, stats.rentPaid]'), [100, 3, true, 300]);
  assert.equal(resumed.run('stockCount("green")'), 1);
  assert.equal(resumed.read('shelfStock.green.filter(Boolean)[0].id'), 301);
  assert.equal(resumed.element('upgradesPanel').style.display, 'flex');
});

test('marketing cannot be bought twice by refreshing the night market', () => {
  const game = boot();
  game.run('titleOpen = false; coins = 100; running = false; over = true');
  game.element('restartBtn').fire();
  upgradeClick(game, 'marketing', 'buy');
  const resumed = boot(game.storage);
  resumed.element('continueBtn').fire();
  upgradeClick(resumed, 'marketing', 'buy');
  assert.deepEqual(resumed.read('[coins, reputation, marketingTonight]'), [80, 30, true]);
  assert.equal(resumed.run("upState(upById('marketing'))"), 'done');
});

function prepareDeal(game) {
  game.run(`titleOpen = false; running = true; over = false; coins = 100; carry = []; stats = freshStats();
    const seller = { id: 123, floor: 10, ask: 20, patience: 100, maxPatience: 100,
      book: { id: 456, genre: 'green', sellPrice: 25 }, state: 'haggle' };
    haggle = { seller, offer: 10 }; $('offerSlider').value = '10';`);
}

test('repeated offer events charge once and transfer exactly one book', () => {
  const game = boot(); prepareDeal(game);
  game.element('offerBtn').fire();
  assert.equal(game.element('offerBtn').disabled, true);
  game.element('offerBtn').fire();
  assert.deepEqual(game.read('[coins, carry.length, stats.bought, stats.spent]'), [90, 1, 1, 10]);
  assert.equal(game.read('carry[0].id'), 456);
  game.element('revealOk').fire();
  game.element('revealOk').fire();
  game.element('offerBtn').fire();
  assert.deepEqual(game.read('[coins, carry.length, stats.bought]'), [90, 1, 1]);
});

test('offers cannot spend unavailable cash or complete while paused', () => {
  const game = boot(); prepareDeal(game);
  game.run('coins = 5'); game.element('offerBtn').fire();
  assert.deepEqual(game.read('[coins, carry.length, stats.bought]'), [5, 0, 0]);
  game.run('coins = 100; colOpen = true'); game.element('offerBtn').fire();
  assert.deepEqual(game.read('[coins, carry.length, stats.bought]'), [100, 0, 0]);
});

test('Collections blocks actions and movement input, then restores normal controls', () => {
  const game = boot();
  game.run(`titleOpen = false; running = true; over = false;
    player.x = BUY_COUNTER.x + 100; player.y = BUY_COUNTER.y - 20;
    customers = [{ id: 1, kind: 'seller', state: 'haggle', x: player.x, y: player.y,
      book: { id: 2, genre: 'green', sellPrice: 25 }, ask: 20, floor: 10, patience: 100, maxPatience: 100 }];
    keys.w = true; clickTarget = { x: 400, y: 400 }; openCollections(null);`);
  assert.deepEqual(game.read('[Object.keys(keys).length, clickTarget, colOpen]'), [0, null, true]);
  game.fire('keydown', { key: 'e', preventDefault() {} });
  game.fire('keydown', { key: 'w', preventDefault() {} });
  game.element('actionBtn').fire();
  game.element('game').fire('pointerdown', { clientX: 500, clientY: 400 });
  assert.deepEqual(game.read('[haggle, Object.keys(keys).length, clickTarget]'), [null, 0, null]);
  game.element('colClose').fire();
  game.fire('keydown', { key: 'e', preventDefault() {} });
  assert.equal(game.run('haggle.seller.id'), 1);
});

test('blur clears held movement and click destinations', () => {
  const game = boot();
  game.run('keys.w = true; clickTarget = { x: 100, y: 100 }');
  game.fire('blur');
  assert.deepEqual(game.read('[Object.keys(keys).length, clickTarget]'), [0, null]);
});
