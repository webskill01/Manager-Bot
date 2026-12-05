import { useCallback, useEffect, useState } from 'react';
import { api, whenLoggedOut } from '../api.js';
import { ago, num, botLabel } from '../format.js';
import { Badge, Button, Card, Drawer, Empty, Field, Icon, Kpi, Loading, Modal, PageHead, Spinner, cx, inputCls, useToast } from '../ui.jsx';

const REFRESH_MS = 10e3;

// Why a ride didn't go out, in plain words (keys come from core/forwarder).
const SKIPS = {
  variety: 'Variety skip', noMatch: 'No city match', noCity: 'No city group', noTargets: 'No groups left',
  rateLimit: 'Hit hourly/daily limit', stale: 'Older than 2 min', duplicate: 'Already sent (2h)', paused: 'Paused',
  offline: 'WhatsApp offline', warmup: 'Warm-up', source: 'Not its source', disabled: 'Forwarding off', breaker: 'Send errors (cool-off)',
};
const skipLabel = (k) => k.startsWith('fb:') ? `Fallback · ${k.slice(3)}` : SKIPS[k] || k;
const dur = (ms) => { const m = Math.floor(ms / 60e3); return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d ${Math.floor(m % 1440 / 60)}h`; };

// One word for a bot's state + its badge tone.
function health(b) {
  if (!b.ok) return ['Unreachable', 'red'];
  const s = b.state;
  if (s.loggedOut) return ['Logged out', 'red'];
  if (s.waitingForQr) return ['Needs QR scan', 'red'];
  if (!s.connected) return ['Reconnecting', 'amber'];
  if (s.warmingUp) return ['Warm-up', 'amber'];
  return ['Online', 'green'];
}
const capped = (f, set) => (f?.usage?.day || 0) >= (set?.limits?.daily || 1200);

function feed(f, set) {
  if (!f?.enabled) return ['Forwarding off', 'gray'];
  if (f.paused) return ['Paused', 'amber'];
  if (capped(f, set)) return ['24h limit · rolling', 'amber'];
  if (f.fallback) return ['Fallback · own groups', 'amber'];
  if (f.stream?.connected) return ['App feed live', 'blue'];
  return ['Feed connecting', 'amber'];
}

export default function App() {
  const [me, setMe] = useState(undefined);
  const load = useCallback(() => api('/me').then(setMe, () => setMe(null)), []);
  useEffect(() => { whenLoggedOut(() => setMe(null)); load(); }, [load]);
  const [tab, setTab] = useState(() => location.hash === '#/activity' ? 'activity' : 'bots');
  useEffect(() => { location.hash = `#/${tab}`; }, [tab]);

  if (me === undefined) return <Loading />;
  if (!me) return <Login onDone={load} />;
  const logout = async () => { await api('/logout', { method: 'POST' }).catch(() => {}); setMe(null); };

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur border-b border-line">
        <div className="max-w-[1400px] mx-auto px-3 sm:px-6 lg:px-8 h-14 flex items-center gap-4">
          <div className="flex items-center gap-2.5 mr-2">
            <img src="/logo.png" alt="" className="w-8 h-8 rounded-lg" />
            <div className="leading-tight">
              <div className="font-semibold text-sm">Bots</div>
              <div className="text-[11px] text-ink-60 hidden sm:block">EaseCab · ride forwarding</div>
            </div>
          </div>
          <nav className="hidden sm:flex gap-1">
            {[['bots', 'Bots', 'bars'], ['activity', 'Activity', 'activity']].map(([k, l, i]) => (
              <button key={k} type="button" onClick={() => setTab(k)}
                className={cx('h-9 px-3 rounded-lg text-sm font-medium inline-flex items-center gap-2 transition', tab === k ? 'bg-brand-sky text-brand-deep' : 'text-ink-60 hover:bg-bg hover:text-ink')}>
                <Icon name={i} />{l}
              </button>
            ))}
          </nav>
          <Button variant="ghost" size="sm" icon="logout" className="ml-auto" onClick={logout} aria-label="Sign out" title="Sign out" />
        </div>
      </header>
      <main className="px-3 sm:px-6 lg:px-8 pt-4 pb-24 sm:py-6 lg:py-7 max-w-[1400px] mx-auto">
        {tab === 'bots' ? <Bots /> : <Activity />}
      </main>
      <nav className="sm:hidden fixed bottom-0 inset-x-0 z-30 bg-white/95 backdrop-blur border-t border-line grid grid-cols-2 pb-[env(safe-area-inset-bottom)]">
        {[['bots', 'Bots', 'bars'], ['activity', 'Activity', 'activity']].map(([k, l, i]) => (
          <button key={k} type="button" onClick={() => setTab(k)}
            className={cx('h-14 flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium', tab === k ? 'text-brand-deep' : 'text-ink-60')}>
            <Icon name={i} className="w-5 h-5" />{l}
          </button>
        ))}
      </nav>
    </div>
  );
}

function Login({ onDone }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setError('');
    try { await api('/login', { method: 'POST', body: { password } }); onDone(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <div className="min-h-screen grid place-items-center px-4 py-10 bg-gradient-to-b from-brand-sky to-bg">
      <div className="w-full max-w-sm">
        <div className="flex flex-col items-center mb-6">
          <img src="/logo.png" alt="EaseCab" className="w-14 h-14 rounded-2xl shadow-card" />
          <h1 className="text-xl font-semibold mt-4">Bots</h1>
          <p className="text-sm text-ink-60 mt-1">Ride forwarding · admin</p>
        </div>
        <form onSubmit={submit} className="bg-white border border-line rounded-2xl shadow-card p-6 space-y-4">
          <Field label="Password"><input type="password" className={inputCls} value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" autoFocus required /></Field>
          {error && <p className="text-sm text-bad">{error}</p>}
          <Button type="submit" className="w-full" disabled={busy}>Sign in</Button>
        </form>
      </div>
    </div>
  );
}

function useBots() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const refresh = useCallback(() => api('/bots').then((d) => { setData(d); setError(''); }, (e) => setError(e.message)), []);
  useEffect(() => {
    refresh();
    const t = setInterval(() => document.visibilityState === 'visible' && refresh(), REFRESH_MS);
    return () => clearInterval(t);
  }, [refresh]);
  return { data, error, refresh };
}

function Bots() {
  const { data, error, refresh } = useBots();
  const [open, setOpen] = useState(null);
  if (!data) return error ? <Empty title="Couldn't load the bots" hint={error} /> : <Loading />;
  const live = data.bots.filter(b => b.ok);
  const f = (b) => b.state.forwarding || {};
  const sum = (fn) => live.reduce((n, b) => n + (fn(b) || 0), 0);
  const online = live.filter(b => b.state.connected).length;
  const current = data.bots.find(b => b.name === open);

  return (
    <>
      <PageHead title="Bots" sub={`Updated ${ago(new Date(data.at))} · refreshes every 10s${error ? ` · last refresh failed: ${error}` : ''}`}>
        <Button variant="secondary" size="sm" icon="refresh" onClick={refresh}>Refresh</Button>
      </PageHead>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 sm:gap-3 mb-4 sm:mb-6">
        <Kpi label="Online" value={`${online}/${data.bots.length}`} tone={online < data.bots.length ? 'bad' : 'ok'} sub="WhatsApp connected" />
        <Kpi label="Rides sent · 24h" value={num(sum(b => f(b).usage?.day))} tone="brand" sub="counted per ride" />
        <Kpi label="Messages since restart" value={num(sum(b => f(b).sent))} sub="one ride → many groups" />
        <Kpi label="Send errors" value={num(sum(b => f(b).errors))} tone={sum(b => f(b).errors) ? 'bad' : undefined} sub="since restart" />
      </div>
      <div className="grid md:grid-cols-2 gap-3 sm:gap-4">
        {data.bots.map(b => <BotCard key={b.name} bot={b} onOpen={() => setOpen(b.name)} onChanged={refresh} />)}
      </div>
      <Drawer open={!!current} onClose={() => setOpen(null)} title={current ? botLabel(current.name) : ''} width="max-w-2xl">
        {current && <BotDetail bot={current} onChanged={refresh} />}
      </Drawer>
    </>
  );
}

function usePatch(name, onChanged) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const patch = async (body, msg = 'Saved') => {
    setBusy(true);
    try { await api(`/bots/${name}/forwarder`, { method: 'POST', body }); toast(msg); await onChanged(); }
    catch (e) { toast(e.message, 'bad'); } finally { setBusy(false); }
  };
  return { patch, busy };
}

function Toggle({ on, onChange, disabled, label }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)}
      className={cx('relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition disabled:opacity-50', on ? 'bg-brand' : 'bg-slate-300')}>
      <span className={cx('inline-block h-5 w-5 rounded-full bg-white shadow transition', on ? 'translate-x-[22px]' : 'translate-x-0.5')} />
    </button>
  );
}

function Meter({ label, value, max }) {
  const pct = Math.min(100, Math.round((value / max) * 100));
  return (
    <div>
      <div className="flex justify-between text-xs mb-1"><span className="text-ink-60">{label}</span><span className="tabular-nums font-medium">{num(value)} <span className="text-ink-40">/ {num(max)}</span></span></div>
      <div className="h-1.5 rounded-full bg-slate-100 overflow-hidden"><div className={cx('h-full rounded-full', pct >= 90 ? 'bg-bad' : pct >= 70 ? 'bg-warn' : 'bg-brand')} style={{ width: `${pct}%` }} /></div>
    </div>
  );
}

// Rides per hour over the last 24h, oldest left.
function Bars({ data = [] }) {
  const max = Math.max(1, ...data);
  return (
    <div>
      <div className="flex items-end gap-[3px] h-14" aria-label="Rides sent per hour, last 24 hours">
        {data.map((v, i) => (
          <div key={i} className="flex-1 rounded-sm bg-brand/80 hover:bg-brand-deep min-h-[2px]" style={{ height: `${(v / max) * 100}%` }} title={`${24 - i}h ago: ${v} rides`} />
        ))}
      </div>
      <div className="flex justify-between text-[10px] text-ink-40 mt-1"><span>24h ago</span><span>now</span></div>
    </div>
  );
}

function BotCard({ bot, onOpen, onChanged }) {
  const [hl, tone] = health(bot);
  const { patch, busy } = usePatch(bot.name, onChanged);
  if (!bot.ok) {
    return (
      <Card className="p-5">
        <div className="flex items-center justify-between"><h2 className="font-semibold">{botLabel(bot.name)}</h2><Badge tone={tone}>{hl}</Badge></div>
        <p className="text-sm text-ink-60 mt-3">{bot.error}</p>
        <p className="text-xs text-ink-40 mt-1">Check the process with pm2, and that PANEL_TOKEN matches.</p>
      </Card>
    );
  }
  const s = bot.state, f = s.forwarding || {}, set = s.settings || {}, u = f.usage || {};
  const [fl, ftone] = feed(f, set);
  const atCap = capped(f, set);
  const needsLink = s.loggedOut || s.waitingForQr;
  const skipped = Object.values(f.skipped || {}).reduce((a, b) => a + b, 0);
  return (
    <Card className="p-4 sm:p-5 flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2"><h2 className="font-semibold text-lg">{botLabel(bot.name)}</h2><Badge tone={tone}>{hl}</Badge></div>
          <div className="text-xs text-ink-60 mt-0.5">{num(s.members)} members · up {dur(s.uptime)} · {set.mode} · sources {set.sources}</div>
        </div>
        <Badge tone={ftone}>{fl}</Badge>
      </div>
      {needsLink && (
        <div className="rounded-xl bg-red-50 border border-red-200 p-3 flex flex-col sm:flex-row sm:items-center gap-3">
          <p className="text-sm text-bad flex-1">{s.loggedOut ? 'WhatsApp logged this bot out. Reset the session and scan a new QR.' : 'Waiting for a QR scan to link WhatsApp.'}</p>
          <Button variant="danger" size="sm" icon="key" className="h-10 sm:h-8" onClick={onOpen}>{s.loggedOut ? 'Reset & scan QR' : 'Scan QR'}</Button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <label className="flex items-center gap-2.5 text-sm font-medium"><Toggle label="Forwarding" on={set.enabled} disabled={busy} onChange={v => patch({ enabled: v }, v ? 'Forwarding on' : 'Forwarding off')} />Forwarding</label>
        <label className="flex items-center gap-2.5 text-sm font-medium"><Toggle label="Paused" on={set.paused} disabled={busy || !set.enabled} onChange={v => patch({ paused: v }, v ? 'Paused' : 'Resumed')} />Paused</label>
        <span className="text-sm text-ink-60">Skips <b className="text-ink">{Math.round(set.skipChance * 100)}%</b></span>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <Meter label="This hour" value={u.hour || 0} max={set.limits?.hourly || 100} />
        <Meter label="Last 24h" value={u.day || 0} max={set.limits?.daily || 1200} />
      </div>
      {atCap && (
        <p className="text-xs rounded-lg bg-amber-50 border border-amber-200 text-ink-60 px-3 py-2">
          <b className="text-ink">24h limit reached — still forwarding, slowly.</b> The limit counts the last 24 hours, so a ride goes out each time one from 24h ago drops off: about <b className="text-ink">{num(u.rollOff || 0)}</b> in the next hour. Raise “Rides / day” in Manage to send more.
        </p>
      )}
      <Bars data={u.byHour} />

      <div className="grid grid-cols-4 gap-1.5 sm:gap-2 text-center">
        {[['Received', f.received], ['Matched', f.matched], ['Messages', f.sent], ['Skipped', skipped]].map(([l, v]) => (
          <div key={l} className="rounded-lg bg-bg py-2"><div className="text-base font-semibold tabular-nums">{num(v)}</div><div className="text-[11px] text-ink-60">{l}</div></div>
        ))}
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-ink-60">
        <span>Last sent {u.lastSentAt ? ago(new Date(u.lastSentAt)) : '—'} · last received {f.lastRideAt ? ago(new Date(f.lastRideAt)) : '—'}{f.errors ? <span className="text-bad"> · {f.errors} errors</span> : null}</span>
        <Button variant="secondary" size="sm" className="h-10 sm:h-8 w-full sm:w-auto" onClick={onOpen}>Manage</Button>
      </div>
    </Card>
  );
}

function BotDetail({ bot, onChanged }) {
  const toast = useToast();
  const { patch, busy } = usePatch(bot.name, onChanged);
  const [confirm, setConfirm] = useState(false);
  if (!bot.ok) return <Empty title="Bot unreachable" hint={bot.error} />;
  const s = bot.state, f = s.forwarding || {}, set = s.settings, per = f.usage?.perTarget || {};
  const skips = Object.entries(f.skipped || {}).sort((a, b) => b[1] - a[1]);
  const restart = async () => {
    setConfirm(false);
    try { await api(`/bots/${bot.name}/restart`, { method: 'POST' }); toast('Restarting — back in ~30s', 'info'); setTimeout(onChanged, 5000); }
    catch (e) { toast(e.message, 'bad'); }
  };
  const flip = (key, jid) => patch({ [key]: set[key].includes(jid) ? set[key].filter(x => x !== jid) : [...set[key], jid] });

  return (
    <div className="p-4 sm:p-5 space-y-6">
      <Session bot={bot} onChanged={onChanged} onRestart={() => setConfirm(true)} />
      <section className="space-y-4">
        <h3 className="text-sm font-semibold">Forwarding</h3>
        <div className="grid sm:grid-cols-2 gap-3">
          <Row label="Forwarding" hint="Off = no rides at all"><Toggle label="Forwarding" on={set.enabled} disabled={busy} onChange={v => patch({ enabled: v })} /></Row>
          <Row label="Paused" hint="Only pinned groups still get rides"><Toggle label="Paused" on={set.paused} disabled={busy} onChange={v => patch({ paused: v })} /></Row>
        </div>
        <Row label="Sources" hint="All = every app ride routed by city · Own = only its old source groups">
          <div className="flex rounded-lg border border-line p-0.5">
            {['all', 'own'].map(k => (
              <button key={k} type="button" disabled={busy} onClick={() => k !== set.sources && patch({ sources: k })}
                className={cx('h-8 px-4 rounded-md text-xs font-medium capitalize', set.sources === k ? 'bg-brand-sky text-brand-deep' : 'text-ink-60')}>{k}</button>
            ))}
          </div>
        </Row>
        <Tuning set={set} busy={busy} patch={patch} key={JSON.stringify([set.skipChance, set.limits, set.jitterMs])} />
      </section>

      <section>
        <h3 className="text-sm font-semibold mb-2">Groups it posts to <span className="text-ink-40 font-normal">· {s.targets.length}</span></h3>
        <div className="border border-line rounded-xl divide-y divide-line">
          {s.targets.map(t => {
            const off = set.disabledTargets.includes(t.jid), pinned = set.alwaysOn.includes(t.jid);
            return (
              <div key={t.jid} className={cx('flex items-center gap-3 px-3 py-2.5', off && 'bg-bg')}>
                <div className="min-w-0 flex-1">
                  <div className={cx('text-sm font-medium truncate', off && 'text-ink-40 line-through')}>{t.name || t.jid.slice(0, 18) + '…'}</div>
                  <div className="text-xs text-ink-60 truncate">
                    {t.via.join(', ')} · {num(per[t.jid] || 0)} sent
                    {!t.member && <span className="text-bad"> · bot not in this group</span>}
                  </div>
                </div>
                <button type="button" disabled={busy} onClick={() => flip('alwaysOn', t.jid)} title="Pinned groups keep getting rides while paused"
                  className={cx('h-9 sm:h-7 px-2.5 sm:px-2 rounded-md text-[11px] font-medium border', pinned ? 'border-brand bg-brand-sky text-brand-deep' : 'border-line text-ink-40 hover:text-ink')}>Pinned</button>
                <Toggle label={`Send to ${t.name || t.jid}`} on={!off} disabled={busy} onChange={() => flip('disabledTargets', t.jid)} />
              </div>
            );
          })}
        </div>
      </section>

      <section>
        <h3 className="text-sm font-semibold mb-2">Why rides were skipped <span className="text-ink-40 font-normal">· since restart</span></h3>
        {skips.length ? (
          <div className="border border-line rounded-xl divide-y divide-line">
            {skips.map(([k, v]) => <div key={k} className="flex justify-between px-3 py-2 text-sm"><span className="text-ink-60">{skipLabel(k)}</span><span className="tabular-nums font-medium">{num(v)}</span></div>)}
          </div>
        ) : <p className="text-sm text-ink-60">Nothing skipped yet.</p>}
        <p className="text-xs text-ink-40 mt-2">App feed: {f.stream?.connected ? 'connected' : 'not connected'} · {num(f.stream?.seen)} rides seen{s.telegram !== undefined && ` · Telegram ${s.telegram ? 'on' : 'off'}`}</p>
      </section>

      <Modal open={confirm} onClose={() => setConfirm(false)} title={`Restart ${botLabel(bot.name)}?`}>
        <p className="text-sm text-ink-60 mb-4">It goes offline for about 30 seconds. Rides in that window are skipped.</p>
        <div className="grid grid-cols-2 sm:flex sm:justify-end gap-2"><Button variant="secondary" onClick={() => setConfirm(false)}>Cancel</Button><Button variant="danger" onClick={restart}>Restart</Button></div>
      </Modal>
    </div>
  );
}

// WhatsApp link: reconnect (same keys), restart, reset (keys moved aside → new QR), end warm-up.
function Session({ bot, onChanged, onRestart }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [askReset, setAskReset] = useState(false);
  const [typed, setTyped] = useState('');
  const [scan, setScan] = useState(false);
  const s = bot.state;
  const needsLink = s.loggedOut || s.waitingForQr;
  const run = async (action, msg) => {
    setBusy(true);
    try { await api(`/bots/${bot.name}/session/${action}`, { method: 'POST' }); toast(msg, 'info'); setTimeout(onChanged, 2000); return true; }
    catch (e) { toast(e.message, 'bad'); return false; } finally { setBusy(false); }
  };
  const closeReset = () => { setAskReset(false); setTyped(''); };
  const reset = async () => { closeReset(); if (await run('reset', 'Session reset — waiting for the QR')) setScan(true); };
  const [hl, tone] = health(bot);

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">WhatsApp session</h3>
        <Badge tone={tone}>{hl}</Badge>
      </div>
      {needsLink && (
        <div className="rounded-xl bg-red-50 border border-red-200 p-3 space-y-3">
          <p className="text-sm text-bad">{s.loggedOut
            ? 'WhatsApp logged this number out. Reconnecting won’t help: reset the session, then scan the new QR from the bot’s phone.'
            : 'The bot is waiting for a QR scan.'}</p>
          <Button variant="danger" icon="key" className="w-full sm:w-auto" disabled={busy} onClick={() => (s.loggedOut ? setAskReset(true) : setScan(true))}>
            {s.loggedOut ? 'Reset & scan QR' : 'Show QR'}
          </Button>
        </div>
      )}
      {s.warmingUp && (
        <Row label="Warm-up" hint="Newly linked: forwarding holds off for a while so WhatsApp doesn't flag it">
          <Button variant="secondary" size="sm" className="h-10 sm:h-8" disabled={busy} onClick={() => run('end-warmup', 'Warm-up ended — reconnecting')}>End warm-up</Button>
        </Row>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <ActionBtn icon="refresh" title="Reconnect" hint="New connection, same login" disabled={busy || s.loggedOut} onClick={() => run('reconnect', 'Reconnecting…')} />
        <ActionBtn icon="play" title="Restart bot" hint="Whole process, ~30s offline" disabled={busy} onClick={onRestart} />
        <ActionBtn icon="key" title="Reset session" hint="Unlink, scan a new QR" danger disabled={busy} onClick={() => setAskReset(true)} />
      </div>

      <Modal open={askReset} onClose={closeReset} title={`Reset ${botLabel(bot.name)}'s session?`}>
        <ul className="text-sm text-ink-60 space-y-1.5 mb-4 list-disc pl-5">
          <li>The bot drops its WhatsApp login and shows a new QR here.</li>
          <li>Scan it from the bot's phone: WhatsApp → Linked devices → Link a device.</li>
          <li>Old keys are kept on the server as a backup; nothing is deleted.</li>
          <li>Forwarding stops until it's linked again, and a fresh link starts a warm-up.</li>
        </ul>
        <Field label="Type RESET to confirm"><input className={inputCls} value={typed} onChange={e => setTyped(e.target.value)} autoCapitalize="characters" autoComplete="off" /></Field>
        <div className="grid grid-cols-2 sm:flex sm:justify-end gap-2 mt-4">
          <Button variant="secondary" onClick={closeReset}>Cancel</Button>
          <Button variant="danger" disabled={typed.trim().toUpperCase() !== 'RESET' || busy} onClick={reset}>Reset</Button>
        </div>
      </Modal>
      {scan && <ScanQr bot={bot} onChanged={onChanged} onClose={() => setScan(false)} />}
    </section>
  );
}

const ActionBtn = ({ icon, title, hint, danger, ...p }) => (
  <button type="button" {...p}
    className={cx('flex items-center gap-3 text-left rounded-xl border px-3 py-3 min-h-[56px] transition disabled:opacity-50 disabled:cursor-not-allowed',
      danger ? 'border-red-200 hover:bg-red-50' : 'border-line hover:bg-bg')}>
    <Icon name={icon} className={cx('w-5 h-5 shrink-0', danger ? 'text-bad' : 'text-brand-deep')} />
    <span className="min-w-0"><span className={cx('block text-sm font-medium', danger && 'text-bad')}>{title}</span><span className="block text-xs text-ink-60">{hint}</span></span>
  </button>
);

// Polls the QR every 3s (WhatsApp rotates it about every 20s) and the bot state, until linked.
function ScanQr({ bot, onChanged, onClose }) {
  const toast = useToast();
  const [qr, setQr] = useState(null);
  const [number, setNumber] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const linked = bot.ok && bot.state.connected;
  useEffect(() => {
    if (linked) return;
    let alive = true;
    const tick = () => {
      api(`/bots/${bot.name}/qr`).then((d) => alive && setQr(d), () => alive && setQr(null));
      onChanged();
    };
    tick();
    const t = setInterval(tick, 3000);
    return () => { alive = false; clearInterval(t); };
  }, [bot.name, linked, onChanged]);
  const pair = async (e) => {
    e.preventDefault();
    setBusy(true);
    try { setCode((await api(`/bots/${bot.name}/session/pair`, { method: 'POST', body: { number } })).result); }
    catch (err) { toast(err.message, 'bad'); } finally { setBusy(false); }
  };

  return (
    <Modal open onClose={onClose} title={linked ? 'Linked' : `Link ${botLabel(bot.name)}`}>
      {linked ? (
        <div className="text-center space-y-4">
          <div className="mx-auto w-14 h-14 rounded-full bg-green-50 grid place-items-center"><Icon name="check" className="w-7 h-7 text-ok" /></div>
          <p className="text-sm text-ink-60">WhatsApp is connected. A fresh link starts a warm-up; you can end it from the session section.</p>
          <Button className="w-full" onClick={onClose}>Done</Button>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="mx-auto w-full max-w-[300px] aspect-square rounded-xl border border-line grid place-items-center bg-white overflow-hidden">
            {qr?.image ? <img src={qr.image} alt="WhatsApp QR code" className="w-full h-full" /> : <div className="text-center text-sm text-ink-60 px-6"><Spinner className="w-6 h-6 mx-auto mb-2" />Waiting for a QR from WhatsApp…</div>}
          </div>
          <p className="text-xs text-ink-60 text-center">On the bot's phone: WhatsApp → Linked devices → Link a device, then scan. It refreshes on its own.</p>
          <form onSubmit={pair} className="border-t border-line pt-4 space-y-2">
            <div className="text-sm font-medium">Or link with a code</div>
            <div className="flex gap-2">
              <input className={inputCls} inputMode="numeric" placeholder="Bot's phone number" value={number} onChange={e => setNumber(e.target.value.replace(/\D/g, ''))} />
              <Button type="submit" variant="secondary" className="shrink-0" disabled={busy || number.length < 10 || !qr?.image}>Get code</Button>
            </div>
            {code && <div className="rounded-lg bg-brand-sky text-brand-deep text-center font-mono text-2xl tracking-[0.3em] py-3 select-all">{code}</div>}
            <p className="text-xs text-ink-40">On the phone pick "Link with phone number instead" and type the code.</p>
          </form>
        </div>
      )}
    </Modal>
  );
}

const Row = ({ label, hint, children }) => (
  <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-line px-3 sm:px-4 py-3">
    <div className="min-w-0"><div className="text-sm font-medium">{label}</div>{hint && <div className="text-xs text-ink-60">{hint}</div>}</div>
    {children}
  </div>
);

// Number settings: edited locally, sent together on Save.
function Tuning({ set, busy, patch }) {
  const [skip, setSkip] = useState(Math.round(set.skipChance * 100));
  const [hourly, setHourly] = useState(set.limits.hourly);
  const [daily, setDaily] = useState(set.limits.daily);
  const [jmin, setJmin] = useState(set.jitterMs[0] / 1000);
  const [jmax, setJmax] = useState(set.jitterMs[1] / 1000);
  const body = { skipChance: skip / 100, limits: { hourly: +hourly, daily: +daily }, jitterMs: [Math.round(jmin * 1000), Math.round(jmax * 1000)] };
  const dirty = JSON.stringify(body) !== JSON.stringify({ skipChance: set.skipChance, limits: set.limits, jitterMs: set.jitterMs });
  return (
    <div className="rounded-xl border border-line p-3 sm:p-4 space-y-4">
      <Field label={`Variety skip · ${skip}% of rides`} hint="This bot sits out a random share of rides, so groups differ from the app">
        <input type="range" min="0" max="90" step="5" value={skip} onChange={e => setSkip(+e.target.value)} className="w-full accent-brand" />
      </Field>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <Field label="Rides / hour"><input type="number" min="1" max="500" className={inputCls} value={hourly} onChange={e => setHourly(e.target.value)} /></Field>
        <Field label="Rides / day"><input type="number" min="1" max="5000" className={inputCls} value={daily} onChange={e => setDaily(e.target.value)} /></Field>
        <Field label="Delay min (s)"><input type="number" min="0" max="60" className={inputCls} value={jmin} onChange={e => setJmin(e.target.value)} /></Field>
        <Field label="Delay max (s)"><input type="number" min="0" max="60" className={inputCls} value={jmax} onChange={e => setJmax(e.target.value)} /></Field>
      </div>
      <div className="flex justify-end"><Button size="sm" className="h-10 sm:h-8 w-full sm:w-auto" disabled={busy || !dirty} onClick={() => patch(body)}>Save</Button></div>
    </div>
  );
}

function Activity() {
  const [lines, setLines] = useState(null);
  useEffect(() => { api('/audit').then(d => setLines(d.lines), () => setLines([])); }, []);
  if (!lines) return <Loading />;
  return (
    <>
      <PageHead title="Activity" sub="Every change made from this panel" />
      <Card>
        {lines.length ? (
          <div className="divide-y divide-line">
            {lines.map((l, i) => (
              <div key={i} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-3 text-sm">
                <span className="text-ink-40 text-xs tabular-nums w-28 shrink-0">{new Date(l.at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
                <Badge tone={l.action === 'restart' ? 'amber' : l.action === 'login-failed' ? 'red' : 'blue'}>{l.action}</Badge>
                {l.bot !== '-' && <span className="font-medium">{botLabel(l.bot)}</span>}
                <span className="text-ink-60 text-xs break-all">{l.detail}</span>
              </div>
            ))}
          </div>
        ) : <Empty title="No activity yet" />}
      </Card>
    </>
  );
}
