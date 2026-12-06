import { normalize, predict } from './cycle.ts';
import { todayKey, type DateKey } from './dates.ts';
import { earlierStart } from './thisOrThat.ts';
import type { Coupon, Letter, Moment, Note, PartnerCycle, Person, State } from './store';

/** A record as the sync server stores it. */
export type SyncRecord = {
  kind: string;
  id: string;
  data?: unknown;
  deleted?: boolean;
};

export type PulledRecord = SyncRecord & { author: string; seq: number };

/** Kinds either partner may edit; everything else belongs to its author. */
const SHARED = new Set(['dateIdea', 'couple', 'coupon', 'letter']);

/**
 * The public sync server, reached through Tailscale Funnel so phones without Tailscale can sync.
 * Set EXPO_PUBLIC_SERVER_URL at build time to point the app somewhere else.
 */
export const DEFAULT_SERVER_URL = process.env.EXPO_PUBLIC_SERVER_URL || 'https://bazaar.tail7d7af2.ts.net:8443';

/** Tailnet-only addresses of the same server, which phones paired before the public one existed. */
const TAILNET_ADDRESSES = [/^https?:\/\/100\.120\.105\.81(:8787)?\/?$/i, /^https?:\/\/bazaar(\.tail7d7af2\.ts\.net)?:8787\/?$/i];

/** Moves a phone paired over Tailscale to the public address, so syncing works without Tailscale. */
export function publicServerUrl(serverUrl: string): string {
  return TAILNET_ADDRESSES.some((re) => re.test(serverUrl.trim())) ? DEFAULT_SERVER_URL : serverUrl;
}

/**
 * Whether plain http to this address stays private: a Tailscale address, a MagicDNS
 * name, or this computer. Anywhere else, the token and photos would cross the network unencrypted.
 */
export function isPrivateHttp(serverUrl: string): boolean {
  const match = /^http:\/\/([^/:?#]+|\[[^\]]+\])/i.exec(serverUrl.trim());
  if (!match) return true;
  const host = match[1].toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return true;
  if (host.endsWith('.ts.net') || !host.includes('.')) return true;
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  // Tailscale hands out 100.64.0.0/10.
  return !!ip && Number(ip[1]) === 100 && Number(ip[2]) >= 64 && Number(ip[2]) <= 127;
}

export const recordKey = (r: { kind: string; id: string }) => `${r.kind}:${r.id}`;
export const fingerprint = (data: unknown) => JSON.stringify(data ?? null);

/** Everything this phone publishes, derived from local state. */
export function outgoingRecords(s: State, today: DateKey = todayKey()): Map<string, SyncRecord> {
  const me = s.sync?.memberId;
  const out = new Map<string, SyncRecord>();
  if (!me) return out;
  const add = (kind: string, id: string, data: unknown) => out.set(recordKey({ kind, id }), { kind, id, data });

  const birthday = s.birthdays?.me;
  if (s.names.me) add('profile', me, birthday ? { name: s.names.me, birthday } : { name: s.names.me });
  // The days carry the mood history the streak needs; the latest 60 are plenty.
  if (s.moods.me) add('mood', me, { ...s.moods.me, days: (s.moodDays?.me ?? []).slice(-60) });
  for (const [date, answer] of Object.entries(s.answers)) {
    if (answer.me) add('answer', `${me}:${date}`, { date, text: answer.me });
  }
  for (const n of s.notes) {
    if (n.from === 'me') add('note', n.id, { text: n.text, createdAt: n.createdAt });
  }
  for (const [pair, pick] of Object.entries(s.picks ?? {})) {
    if (pick.me) add('pick', `${me}:${pair}`, { pair, choice: pick.me });
  }
  for (const m of s.moments) {
    if (m.from === 'partner' && m.viewOnce && m.openedAt) add('seen', `${me}:${m.id}`, { at: m.openedAt });
    if (m.from !== 'me' || !m.photoId) continue;
    // Once a view-once moment is opened its photo and video leave the server.
    if (m.viewOnce && m.openedAt) {
      add('moment', m.id, { caption: m.caption, createdAt: m.createdAt, viewOnce: true, openedAt: m.openedAt });
      continue;
    }
    const base = { photoId: m.photoId, caption: m.caption, createdAt: m.createdAt, ...(m.viewOnce ? { viewOnce: true } : {}) };
    if (!m.videoUri && !m.videoId) add('moment', m.id, base);
    // A video goes out once both its still frame and the video itself are on the server.
    else if (m.videoId) add('moment', m.id, { ...base, videoId: m.videoId, videoExt: m.videoExt ?? 'mp4' });
  }

  const { tracking, shareWithPartner, periods, settings } = s.cycle;
  const prediction = tracking && shareWithPartner ? predict(periods, settings, today) : null;
  if (prediction) {
    const shared: PartnerCycle = {
      periodStart: prediction.periodStart,
      periodEnd: prediction.periodEnd,
      nextPeriod: prediction.nextPeriod,
      ovulation: prediction.ovulation,
      fertileStart: prediction.fertileStart,
      fertileEnd: prediction.fertileEnd,
      nextLatest: prediction.nextLatest,
      // Dates only, so their calendar can match yours; notes and symptoms stay on this phone.
      periods: normalize(periods).map((p) => ({ start: p.start, end: p.end, ...(p.ended ? { ended: true } : {}) })),
      settings: { cycleLength: settings.cycleLength, periodLength: settings.periodLength },
    };
    add('cycle', me, shared);
  }

  add('couple', 'settings', { togetherSince: s.togetherSince ?? null });
  if (s.nextDate) add('couple', 'next', { date: s.nextDate.date, label: s.nextDate.label });
  if (s.restores?.length) add('couple', 'restores', { days: [...s.restores].sort() });
  if (s.picksStart) add('couple', 'picks', { start: s.picksStart });
  for (const d of s.dateIdeas) add('dateIdea', d.id, { text: d.text, done: d.done });
  for (const c of s.coupons ?? []) {
    // Either of you may update a coupon (the giver writes it, the other redeems it), so the
    // giver travels inside the data. Field order matters: it must match what was pulled.
    const giver = c.from === 'me' ? me : c.giver;
    if (giver) add('coupon', c.id, { emoji: c.emoji, text: c.text, giver, createdAt: c.createdAt, redeemedAt: c.redeemedAt ?? null });
  }
  for (const l of s.letters ?? []) {
    // Like coupons: the writer seals it and the reader marks it opened.
    const writer = l.from === 'me' ? me : l.writer;
    if (writer) add('letter', l.id, { when: l.when, text: l.text, writer, createdAt: l.createdAt, openedAt: l.openedAt ?? null });
  }
  return out;
}

/**
 * What only this phone knows (names, the anniversary, cycle logs, the chosen look),
 * saved privately on the server under your account so a new phone can get it back.
 * Everything else comes back from the shared records.
 */
export type Backup = Pick<State, 'names' | 'cycle'> & { togetherSince: DateKey | null; appearance: string; font?: string };

export function backupOf(s: State): Backup {
  return {
    names: s.names,
    togetherSince: s.togetherSince ?? null,
    cycle: s.cycle,
    appearance: s.appearance ?? 'system',
    font: s.font ?? 'phone',
  };
}

/** Records that changed since they were last pushed, including deletions. */
export function pendingChanges(s: State, today?: DateKey): SyncRecord[] {
  const pushed = s.sync?.pushed ?? {};
  const current = outgoingRecords(s, today);
  const changes: SyncRecord[] = [];
  for (const [key, record] of current) {
    if (pushed[key] !== fingerprint(record.data)) changes.push(record);
  }
  for (const key of Object.keys(pushed)) {
    if (!current.has(key)) {
      const [kind, ...rest] = key.split(':');
      changes.push({ kind, id: rest.join(':'), deleted: true });
    }
  }
  return changes;
}

/**
 * Folds the partner's records into local state. Moment records need a local
 * photo, so the caller passes the uri it downloaded for each one.
 *
 * `includeMine` also applies records this member wrote, which is how a new
 * phone gets back everything the old one shared after signing in.
 */
export function applyRecords(
  s: State,
  records: PulledRecord[],
  photoUris: Record<string, string> = {},
  includeMine = false,
): State {
  if (!s.sync) return s;
  const me = s.sync.memberId;
  let next: State = { ...s, sync: { ...s.sync, pushed: { ...s.sync.pushed } } };
  const pushed = next.sync!.pushed;

  for (const r of records) {
    const mine = r.author === me;
    if (mine && !includeMine) continue;
    const side: Person = mine ? 'me' : 'partner';
    const data = (r.deleted ? null : r.data) as any;
    const key = recordKey(r);
    if (mine) {
      // Already on the server as it is, so there's nothing to send back.
      if (data) pushed[key] = fingerprint(data);
      else delete pushed[key];
    } else if (SHARED.has(r.kind)) {
      // Remember the partner's version as already in sync so it isn't echoed back.
      if (data) pushed[key] = fingerprint(data);
      else delete pushed[key];
    }

    switch (r.kind) {
      case 'profile':
        if (data?.name) next = { ...next, names: { ...next.names, [side]: data.name } };
        if (data?.birthday) next = { ...next, birthdays: { ...next.birthdays, [side]: data.birthday } };
        break;
      case 'mood': {
        const moods = { ...next.moods };
        if (data) moods[side] = { emoji: data.emoji, label: data.label, at: data.at };
        else delete moods[side];
        const days = new Set<DateKey>([...(next.moodDays?.[side] ?? []), ...(data?.days ?? [])]);
        if (data?.at) days.add(todayKey(new Date(data.at)));
        next = { ...next, moods, moodDays: { ...next.moodDays, [side]: [...days].sort().slice(-60) } };
        break;
      }
      case 'answer': {
        const date = (data?.date ?? r.id.split(':').pop()) as DateKey;
        const day = { ...next.answers[date] };
        if (data) day[side] = data.text;
        else delete day[side];
        next = { ...next, answers: { ...next.answers, [date]: day } };
        break;
      }
      case 'note': {
        const notes = next.notes.filter((n) => n.id !== r.id);
        if (data) notes.push({ id: r.id, text: data.text, from: side, createdAt: data.createdAt } satisfies Note);
        notes.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
        next = { ...next, notes };
        break;
      }
      case 'moment': {
        const before = next.moments.find((m) => m.id === r.id);
        const moments = next.moments.filter((m) => m.id !== r.id);
        const uri = photoUris[r.id];
        if (data?.viewOnce && data.openedAt && !data.photoId) {
          // Opened already, so only the tile saying so is left.
          moments.push({ id: r.id, uri: '', caption: data.caption ?? '', from: side, createdAt: data.createdAt, viewOnce: true, openedAt: data.openedAt });
        } else if (data && uri) {
          const moment: Moment = {
            id: r.id,
            uri,
            caption: data.caption ?? '',
            from: side,
            createdAt: data.createdAt,
            photoId: data.photoId,
          };
          if (data.viewOnce) {
            moment.viewOnce = true;
            if (before?.openedAt) moment.openedAt = before.openedAt;
          }
          if (data.videoId) {
            // The video itself downloads separately; keep a copy that's already here.
            moment.videoId = data.videoId;
            moment.videoExt = data.videoExt ?? 'mp4';
            if (before && before.videoId === data.videoId && before.videoUri) moment.videoUri = before.videoUri;
          }
          moments.push(moment);
        }
        moments.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
        next = { ...next, moments };
        break;
      }
      case 'seen': {
        // A view-once moment was opened; the id is "<member>:<moment id>".
        const momentId = r.id.slice(r.id.indexOf(':') + 1);
        if (data?.at) {
          next = { ...next, moments: next.moments.map((m) => (m.id === momentId && !m.openedAt ? { ...m, openedAt: data.at } : m)) };
        }
        break;
      }
      case 'pick': {
        const pair = (data?.pair ?? r.id.split(':').pop()) as string;
        const picks = { ...next.picks?.[pair] };
        if (data) picks[side] = data.choice;
        else delete picks[side];
        next = { ...next, picks: { ...next.picks, [pair]: picks } };
        break;
      }
      case 'cycle':
        // Your own summary is worked out from your logs, which come back with your backup.
        if (!mine) next = { ...next, partnerCycle: data ?? undefined };
        break;
      case 'couple':
        if (r.id === 'restores') {
          const days = new Set<DateKey>([...(next.restores ?? []), ...(data?.days ?? [])]);
          next = { ...next, restores: [...days].sort() };
          break;
        }
        if (r.id === 'picks') {
          // This or that runs from whichever of you started first, so you both get the same pairs.
          const start = earlierStart(next.picksStart, data?.start);
          next = { ...next, picksStart: start };
          if (start !== data?.start) delete pushed[key];
          break;
        }
        if (r.id === 'next') {
          next = { ...next, nextDate: data ? { date: data.date, label: data.label ?? '' } : undefined };
          break;
        }
        // An empty date from the partner never wipes one set on this phone; ours gets pushed instead.
        if (data?.togetherSince) next = { ...next, togetherSince: data.togetherSince };
        else if (next.togetherSince) delete pushed[key];
        break;
      case 'coupon': {
        const coupons = (next.coupons ?? []).filter((c) => c.id !== r.id);
        if (data) {
          coupons.push({
            id: r.id,
            emoji: data.emoji,
            text: data.text,
            from: data.giver === me ? 'me' : 'partner',
            giver: data.giver,
            createdAt: data.createdAt,
            redeemedAt: data.redeemedAt ?? undefined,
          } satisfies Coupon);
        }
        coupons.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
        next = { ...next, coupons };
        break;
      }
      case 'letter': {
        const letters = (next.letters ?? []).filter((l) => l.id !== r.id);
        if (data) {
          letters.push({
            id: r.id,
            when: data.when,
            text: data.text,
            from: data.writer === me ? 'me' : 'partner',
            writer: data.writer,
            createdAt: data.createdAt,
            openedAt: data.openedAt ?? undefined,
          } satisfies Letter);
        }
        letters.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
        next = { ...next, letters };
        break;
      }
      case 'dateIdea': {
        const exists = next.dateIdeas.some((d) => d.id === r.id);
        const dateIdeas = !data
          ? next.dateIdeas.filter((d) => d.id !== r.id)
          : exists
            ? next.dateIdeas.map((d) => (d.id === r.id ? { id: r.id, text: data.text, done: !!data.done } : d))
            : [{ id: r.id, text: data.text, done: !!data.done }, ...next.dateIdeas];
        next = { ...next, dateIdeas };
        break;
      }
    }
  }
  return next;
}
