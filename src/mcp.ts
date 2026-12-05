import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { b64uDecode, decryptDay, encryptCommand, encryptImage, goalsContext, openDocument, sealDocument } from './crypto';
import { SECTIONS, isRealDate, type ConnectionProps, type Section, type WriteKind } from './env';
import type { DayRecord, Store } from './store';

const MAX_DAILY_RANGE = 31;
const MAX_SLIM_RANGE = 92;
const MAX_PENDING_WRITES = 100;
const MAX_IMAGES_PER_ENTRY = 6;
const MAX_PENDING_IMAGES = 40;
const MAX_IMAGE_BYTES = 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'image/avif'];

const QUEUE_FULL =
  "Too many entries are waiting: the user's iPhone has not synced for a while. Ask them to open the Vitals for AI app, then try again.";

// Attached to every tool so the model reads the numbers the same way each time.
const READING_RULES = [
  'Reading rules:',
  "- Each record is one calendar day in the user's local time zone (the `tz` field).",
  '- Sleep belongs to the day the user woke up; bedtime may be on the previous evening.',
  '- A missing field or a missing day means "not recorded", never zero.',
  '- `not_shared` lists categories the user chose not to share with you; do not guess them.',
  '- `nutrition.meals` lists the meals recorded through Vitals for AI, each with its foods. The day totals also count food logged by other apps.',
  '- This is wellness context, not a diagnosis. Do not give medical advice from it.',
].join('\n');

const dateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

type Day = { date: string; tz?: string } & Partial<Record<Section, unknown>>;

const json = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
});

const fail = (message: string) => ({
  isError: true,
  content: [{ type: 'text' as const, text: message }],
});

const STALE_KEY =
  "The user's health data was re-encrypted with a new key on their phone, so this connection can no longer read it. " +
  'Ask the user to disconnect and connect again from the Vitals for AI app.';

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function checkRange(start: string, end: string, maxDays: number): string | null {
  if (!isRealDate(start) || !isRealDate(end)) {
    return 'Dates must be real calendar dates as YYYY-MM-DD.';
  }
  if (start > end) return 'start_date must not be after end_date.';
  if (addDays(start, maxDays - 1) < end) return `Range too long: ask for at most ${maxDays} days per call.`;
  return null;
}

/**
 * Daily intake targets. A missing field means no target for that nutrient.
 *
 * Version 2 adds targets that move with the day: an energy balance range (eaten minus burned),
 * protein per kilogram of body weight and fat as a share of energy. The fixed fields stay, so
 * an app that only knows version 1 still reads something sensible.
 */
interface Goals {
  v: 1 | 2;
  energy_kcal?: number;
  protein_g?: number;
  fat_g?: number;
  carbs_g?: number;
  balance_min_kcal?: number;
  balance_max_kcal?: number;
  protein_g_per_kg?: number;
  fat_pct?: number;
  updated_at: number;
  updated_by: string;
}

const GOAL_FIELDS = [
  'energy_kcal',
  'protein_g',
  'fat_g',
  'carbs_g',
  'balance_min_kcal',
  'balance_max_kcal',
  'protein_g_per_kg',
  'fat_pct',
] as const;
type GoalField = (typeof GOAL_FIELDS)[number];
const V2_FIELDS: GoalField[] = ['balance_min_kcal', 'balance_max_kcal', 'protein_g_per_kg', 'fat_pct'];

const GOALS_HOW_TO_READ = [
  'How the app turns these into a day\'s targets:',
  '- Energy: if balance_min_kcal and balance_max_kcal are set, the target is a range, energy burned that day (active + resting) plus the balance range. Negative balance is a deficit. Otherwise energy_kcal is a fixed target.',
  '- Protein: protein_g_per_kg × the latest body weight if set, otherwise protein_g.',
  '- Fat: fat_pct per cent of the energy target (middle of the range) if set, otherwise fat_g.',
  '- Carbohydrate: carbs_g if set; with version 2 goals and no carbs_g, whatever energy is left after protein and fat.',
  '- For today the app counts a full day of resting energy from the start, plus the active energy burned so far.',
].join('\n');

/** What a model sees: the targets and who last changed them, without internal fields. */
function describeGoals(goals: Goals | null) {
  if (!goals || GOAL_FIELDS.every((field) => goals[field] === undefined)) return null;
  return {
    version: goals.v ?? 1,
    ...Object.fromEntries(GOAL_FIELDS.map((field) => [field, goals[field] ?? null])),
    updated_at: new Date(goals.updated_at * 1000).toISOString(),
    updated_by: goals.updated_by,
  };
}

class Reader {
  private readonly dataKey: Uint8Array;
  private readonly shared: Section[];

  constructor(
    private readonly store: Store,
    private readonly props: ConnectionProps,
  ) {
    const key = b64uDecode(props.dataKey);
    if (!key || key.length !== 32) throw new Error('Connection has no usable data key');
    this.dataKey = key;
    this.shared = SECTIONS.filter((section) => props.sections.includes(section));
  }

  get sharedSections(): Section[] {
    return this.shared;
  }

  get notShared(): Section[] {
    return SECTIONS.filter((section) => !this.shared.includes(section));
  }

  /**
   * Decrypts records in memory and keeps only what this connection may see. `stale` counts
   * records written with a newer key than the one this connection holds.
   */
  private async open(records: DayRecord[], only?: Section[]): Promise<{ days: Day[]; stale: number }> {
    const wanted = only ? this.shared.filter((section) => only.includes(section)) : this.shared;
    const days: Day[] = [];
    let stale = 0;
    for (const record of records) {
      if (record.keyId !== this.props.keyId) {
        stale++;
        continue;
      }
      let doc: Record<string, unknown>;
      try {
        doc = (await decryptDay(this.dataKey, this.props.userId, record.date, record.nonce, record.ciphertext)) as Record<
          string,
          unknown
        >;
      } catch {
        // Corrupt or tampered record: treated as not recorded rather than failing the whole call.
        continue;
      }
      const day: Day = { date: record.date };
      if (typeof doc.tz === 'string') day.tz = doc.tz;
      for (const section of wanted) {
        if (doc[section] !== undefined && doc[section] !== null) day[section] = doc[section];
      }
      days.push(day);
    }
    return { days, stale };
  }

  /**
   * The user's daily intake goals, or null if none are set. Goals sealed with a newer key than
   * this connection holds read as "none" here; the phone re-seals them when it next syncs.
   */
  async goals(): Promise<Goals | null> {
    const stored = await this.store.goals(this.props.userId);
    if (!stored || stored.keyId !== this.props.keyId) return null;
    try {
      return (await openDocument(this.dataKey, goalsContext(this.props.userId), stored.nonce, stored.ciphertext)) as Goals;
    } catch {
      return null;
    }
  }

  async setGoals(goals: Goals): Promise<void> {
    const sealed = await sealDocument(this.dataKey, goalsContext(this.props.userId), goals);
    await this.store.putGoals(this.props.userId, { keyId: this.props.keyId, ...sealed });
  }

  get clientName(): string {
    return this.props.clientName ?? 'AI app';
  }

  canWrite(kind: WriteKind): boolean {
    return this.props.write?.includes(kind) === true;
  }

  newCommandId(): string {
    return `c_${crypto.randomUUID().replace(/-/g, '')}`;
  }

  /** False when too many writes are waiting, which means the phone has not synced for a long time. */
  async hasRoom(): Promise<boolean> {
    return (await this.store.countCommands(this.props.userId)) < MAX_PENDING_WRITES;
  }

  /** Whether the app that applies writes understands this kind of change. */
  async supports(feature: string): Promise<boolean> {
    this.features ??= await this.store.latestDeviceFeatures(this.props.userId);
    return this.features.includes(feature);
  }

  private features?: string[];

  /** Queues a write for the phone, sealed with this connection's key. Check `hasRoom` first. */
  async queue(command: Record<string, unknown>, id = this.newCommandId()): Promise<string> {
    const createdAt = Math.floor(Date.now() / 1000);
    const body = { ...command, v: 1, created_at: createdAt, client_name: this.props.clientName ?? 'AI app' };
    const sealed = await encryptCommand(this.dataKey, this.props.userId, id, body);
    await this.store.addCommand(this.props.userId, { id, keyId: this.props.keyId, createdAt, ...sealed });
    return id;
  }

  async pendingImages(): Promise<number> {
    return this.store.countImages(this.props.userId);
  }

  /** Seals a fetched picture for the phone and keeps it until the command it belongs to is applied. */
  async storeImage(commandId: string, bytes: Uint8Array): Promise<string> {
    const id = `img_${crypto.randomUUID().replace(/-/g, '')}`;
    const sealed = await encryptImage(this.dataKey, this.props.userId, id, bytes);
    await this.store.addImage(this.props.userId, { id, commandId, keyId: this.props.keyId, ...sealed });
    return id;
  }

  async range(start: string, end: string, only?: Section[]) {
    const records = await this.store.daysInRange(this.props.userId, start, end);
    return { ...(await this.open(records, only)), found: records.length };
  }

  async latest(limit: number) {
    const records = await this.store.latestDays(this.props.userId, limit);
    return { ...(await this.open(records)), found: records.length };
  }
}

/** Mean of every numeric field in a section, with how many days contributed. */
function averages(days: Day[], section: Section): Record<string, { mean: number; days: number }> | undefined {
  const sums = new Map<string, { total: number; count: number }>();
  for (const day of days) {
    const values = day[section];
    if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
    for (const [field, value] of Object.entries(values)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      const entry = sums.get(field) ?? { total: 0, count: 0 };
      entry.total += value;
      entry.count++;
      sums.set(field, entry);
    }
  }
  if (sums.size === 0) return undefined;
  return Object.fromEntries(
    [...sums].map(([field, { total, count }]) => [field, { mean: Number((total / count).toFixed(1)), days: count }]),
  );
}

/** Sent to the AI app when it connects, and only to connections allowed to log nutrition. */
const WRITE_INSTRUCTIONS = [
  "This connection can record what the user eats into their Apple Health with the log_nutrition tool.",
  'When the user asks you to record, log, track or note down food they ate, call log_nutrition in that same turn.',
  'Saying it is recorded, or keeping it in your own notes or memory, does not put it in Apple Health: only the tool call does.',
  'If you change your mind about a meal you logged, correct it with update_nutrition instead of logging it again.',
].join(' ');

/** True for host names that name this machine or a private network rather than a public site. */
function isPrivateHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.local') || name.endsWith('.internal')) return true;
  if (name.includes(':')) return true; // IPv6 literals: no reason for a food picture to use one.
  const parts = name.split('.').map(Number);
  if (parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) {
    const [a, b] = parts;
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return false;
}

/** Downloads a picture an AI app pointed at. Returns the bytes, or why it was not taken. */
async function fetchImage(url: string): Promise<Uint8Array | string> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'not a link';
  }
  if (parsed.protocol !== 'https:') return 'only https links are fetched';
  if (parsed.username || parsed.password || isPrivateHost(parsed.hostname)) return 'not a public address';
  let response: Response;
  try {
    response = await fetch(parsed.toString(), {
      headers: { Accept: IMAGE_TYPES.join(', '), 'User-Agent': 'VitalsForAI-ImageFetch/1.0' },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return 'could not be downloaded';
  }
  if (!response.ok || !response.body) return `the site answered ${response.status}`;
  if (new URL(response.url || parsed.toString()).protocol !== 'https:') return 'redirected away from https';
  const type = (response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
  if (!IMAGE_TYPES.includes(type)) return 'not a JPEG, PNG, WebP, HEIC, GIF or AVIF image';
  const declared = Number(response.headers.get('Content-Length') ?? 0);
  if (declared > MAX_IMAGE_BYTES) return 'larger than 1 MB';
  const chunks: Uint8Array[] = [];
  let size = 0;
  const stream = response.body.getReader();
  for (;;) {
    const { done, value } = await stream.read();
    if (done) break;
    size += value.length;
    if (size > MAX_IMAGE_BYTES) {
      await stream.cancel();
      return 'larger than 1 MB';
    }
    chunks.push(value);
  }
  if (size < 64) return 'empty or broken image';
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function buildServer(reader: Reader): McpServer {
  const server = new McpServer(
    { name: 'vitals-for-ai', version: '0.1.0' },
    reader.canWrite('nutrition') ? { instructions: WRITE_INSTRUCTIONS } : undefined,
  );
  const shared = reader.sharedSections;
  const scopeNote = { shared_sections: shared, not_shared: reader.notShared };
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    'health_overview',
    {
      title: 'Health overview',
      description: `The most recent day on record plus averages over the up-to-7 days before it. Start here.\n\n${READING_RULES}`,
      inputSchema: {},
      annotations: readOnly,
    },
    async () => {
      const { days, stale, found } = await reader.latest(8);
      if (found === 0) return json({ ...scopeNote, message: 'No health data has been synced yet.' });
      if (days.length === 0 && stale > 0) return fail(STALE_KEY);
      const latest = days[days.length - 1];
      const before = days.slice(0, -1);
      const previous: Record<string, unknown> = {};
      for (const section of shared) {
        if (section === 'workouts') continue;
        const mean = averages(before, section);
        if (mean) previous[section] = mean;
      }
      return json({
        ...scopeNote,
        latest_day: latest,
        ...(shared.includes('nutrition') ? { nutrition_goals: describeGoals(await reader.goals()) } : {}),
        previous_days: before.length ? { from: before[0].date, to: before[before.length - 1].date, averages: previous } : null,
      });
    },
  );

  server.registerTool(
    'health_daily',
    {
      title: 'Daily health summaries',
      description: `Full daily summaries for a date range (inclusive, at most ${MAX_DAILY_RANGE} days per call).\n\n${READING_RULES}`,
      inputSchema: {
        start_date: dateString.describe('First day, YYYY-MM-DD'),
        end_date: dateString.describe('Last day, YYYY-MM-DD'),
        sections: z
          .array(z.enum(SECTIONS))
          .optional()
          .describe('Limit the reply to these categories. Omit for everything shared.'),
      },
      annotations: readOnly,
    },
    async ({ start_date, end_date, sections }) => {
      const problem = checkRange(start_date, end_date, MAX_DAILY_RANGE);
      if (problem) return fail(problem);
      const { days, stale } = await reader.range(start_date, end_date, sections);
      if (days.length === 0 && stale > 0) return fail(STALE_KEY);
      return json({ ...scopeNote, from: start_date, to: end_date, days_with_data: days.length, days });
    },
  );

  if (shared.includes('sleep')) {
    server.registerTool(
      'health_sleep',
      {
        title: 'Sleep history',
        description: `Sleep only, one entry per night, for up to ${MAX_SLIM_RANGE} days per call. Use for sleep trends.\n\n${READING_RULES}`,
        inputSchema: {
          start_date: dateString.describe('First wake-up day, YYYY-MM-DD'),
          end_date: dateString.describe('Last wake-up day, YYYY-MM-DD'),
        },
        annotations: readOnly,
      },
      async ({ start_date, end_date }) => {
        const problem = checkRange(start_date, end_date, MAX_SLIM_RANGE);
        if (problem) return fail(problem);
        const { days, stale } = await reader.range(start_date, end_date, ['sleep']);
        if (days.length === 0 && stale > 0) return fail(STALE_KEY);
        const nights = days.filter((day) => day.sleep).map((day) => ({ date: day.date, ...(day.sleep as object) }));
        return json({
          from: start_date,
          to: end_date,
          nights_with_data: nights.length,
          averages: averages(days, 'sleep') ?? null,
          nights,
        });
      },
    );
  }

  if (shared.includes('workouts')) {
    server.registerTool(
      'health_workouts',
      {
        title: 'Workout history',
        description: `Individual workouts for up to ${MAX_SLIM_RANGE} days per call.\n\n${READING_RULES}`,
        inputSchema: {
          start_date: dateString.describe('First day, YYYY-MM-DD'),
          end_date: dateString.describe('Last day, YYYY-MM-DD'),
        },
        annotations: readOnly,
      },
      async ({ start_date, end_date }) => {
        const problem = checkRange(start_date, end_date, MAX_SLIM_RANGE);
        if (problem) return fail(problem);
        const { days, stale } = await reader.range(start_date, end_date, ['workouts']);
        if (days.length === 0 && stale > 0) return fail(STALE_KEY);
        const workouts = days.flatMap((day) =>
          Array.isArray(day.workouts) ? day.workouts.map((workout) => ({ date: day.date, ...(workout as object) })) : [],
        );
        return json({ from: start_date, to: end_date, count: workouts.length, workouts });
      },
    );
  }

  if (shared.includes('nutrition') || reader.canWrite('nutrition')) {
    server.registerTool(
      'get_nutrition_goals',
      {
        title: 'Nutrition goals',
        description:
          "The user's daily intake goals and who last changed them. null means not set. " +
          'Compare against the `nutrition` and `activity` sections of a day to see progress.\n\n' +
          GOALS_HOW_TO_READ,
        inputSchema: {},
        annotations: readOnly,
      },
      async () => json({ goals: describeGoals(await reader.goals()) }),
    );
  }

  if (reader.canWrite('nutrition')) {
    const target = (min: number, max: number, what: string) =>
      z.number().min(min).max(max).nullable().optional().describe(`${what}. Omit to leave unchanged; null to remove it.`);

    server.registerTool(
      'set_nutrition_goals',
      {
        title: 'Set nutrition goals',
        description: [
          "Sets the user's daily intake goals. Takes effect at once and shows in their Vitals for AI app with your name on it.",
          '',
          'Prefer the moving goals: an energy balance range (for example -500 to -300 for a deficit of 300 to 500 kcal a day), protein per kilogram of body weight and fat as a percentage of energy. Carbohydrate then fills the rest.',
          '',
          'Rules:',
          '- Only change goals when the user asks you to, or agrees to a change you proposed. Never on your own initiative.',
          '- Send only what you are changing; the rest stays as it is. Set both ends of the balance range together.',
          '- Tell the user the new goals. These are personal targets, not medical advice.',
          '',
          GOALS_HOW_TO_READ,
        ].join('\n'),
        inputSchema: {
          balance_min_kcal: target(-2000, 2000, 'Lower end of the daily energy balance (eaten minus burned) in kcal; negative is a deficit'),
          balance_max_kcal: target(-2000, 2000, 'Upper end of the daily energy balance in kcal'),
          protein_g_per_kg: target(0.3, 4, 'Protein per kilogram of body weight per day'),
          fat_pct: target(10, 70, 'Fat as a percentage of the energy target'),
          energy_kcal: target(0, 10000, 'Fixed daily energy target in kcal, used only without a balance range'),
          protein_g: target(0, 500, 'Fixed daily protein in grams, used only without protein_g_per_kg'),
          fat_g: target(0, 500, 'Fixed daily fat in grams, used only without fat_pct'),
          carbs_g: target(0, 1500, 'Fixed daily carbohydrate in grams; leave unset to fill the remaining energy'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async (changes) => {
        if (GOAL_FIELDS.every((field) => changes[field] === undefined)) return fail('Nothing to change: give at least one goal.');
        const current = await reader.goals();
        const next: Goals = { v: 1, updated_at: Math.floor(Date.now() / 1000), updated_by: reader.clientName };
        for (const field of GOAL_FIELDS) {
          const change = changes[field];
          const value = change === undefined ? current?.[field] : change;
          if (value === null || value === undefined) continue;
          next[field] = field === 'protein_g_per_kg' ? Number(value.toFixed(2)) : Math.round(value);
        }
        const hasMin = next.balance_min_kcal !== undefined;
        const hasMax = next.balance_max_kcal !== undefined;
        if (hasMin !== hasMax) return fail('Set both balance_min_kcal and balance_max_kcal, or remove both.');
        if (hasMin && next.balance_min_kcal! > next.balance_max_kcal!) {
          return fail('balance_min_kcal must not be above balance_max_kcal.');
        }
        if (current?.v === 2 || V2_FIELDS.some((field) => next[field] !== undefined)) next.v = 2;
        await reader.setGoals(next);
        return json({ status: 'saved', goals: describeGoals(next) });
      },
    );

    const imageUrl = z
      .string()
      .url()
      .max(2048)
      .optional()
      .describe(
        'A picture of it: a direct https link to a JPEG, PNG, WebP or HEIC image of at most 1 MB, such as one you found on the web. ' +
          'It is stored with the entry on the phone. Leave out when you have no real link.',
      );

    const item = z.object({
      name: z.string().trim().min(1).max(80).describe('The food, e.g. "steamed rice"'),
      grams: z.number().min(0).max(5000).optional().describe('How much was eaten, in grams. Estimate if not given.'),
      protein_g: z.number().min(0).max(500).describe('Protein in grams'),
      fat_g: z.number().min(0).max(500).describe('Total fat in grams'),
      carbs_g: z.number().min(0).max(1000).describe('Total carbohydrate in grams'),
      energy_kcal: z.number().min(0).max(6000).optional().describe('Energy in kcal. Omit to derive it from the macros.'),
      image_url: imageUrl,
    });

    const mealShape = {
      meal: z
        .string()
        .trim()
        .min(1)
        .max(40)
        .optional()
        .describe('Which meal this is, in the user\'s language: "Breakfast", "午餐", "Afternoon snack"… Your choice; the app shows it as given.'),
      description: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .optional()
        .describe('Short name for the whole meal, e.g. "beef noodle soup". Needed when items is left out.'),
      items: z
        .array(item)
        .min(1)
        .max(30)
        .optional()
        .describe('Each food in the meal with its own weight and macros. Preferred: the user sees every food. The totals are added up from these.'),
      protein_g: z.number().min(0).max(500).optional().describe('Protein in grams for the whole meal. Only when items is left out.'),
      fat_g: z.number().min(0).max(500).optional().describe('Total fat in grams for the whole meal. Only when items is left out.'),
      carbs_g: z.number().min(0).max(1000).optional().describe('Total carbohydrate in grams for the whole meal. Only when items is left out.'),
      energy_kcal: z
        .number()
        .min(0)
        .max(6000)
        .optional()
        .describe('Energy in kcal for the whole meal. Only when items is left out; omit to derive it from the macros.'),
      eaten_at: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Use YYYY-MM-DDTHH:MM')
        .optional()
        .describe("When it was eaten, in the user's local time, as YYYY-MM-DDTHH:MM."),
      image_url: imageUrl,
    };
    type MealInput = {
      meal?: string;
      description?: string;
      items?: z.infer<typeof item>[];
      protein_g?: number;
      fat_g?: number;
      carbs_g?: number;
      energy_kcal?: number;
      eaten_at?: string;
      image_url?: string;
    };

    const entryId = z
      .string()
      .regex(/^c_[0-9a-f]{32}$/, 'Use the id log_nutrition returned, or one from the meals list of a day')
      .describe('The entry to change: the id log_nutrition returned, or an id from `nutrition.meals` in health_daily.');

    const outdatedApp =
      "The user's Vitals for AI app is too old to change entries. Ask them to update the app, or to delete the entry in the app themselves.";

    /** Turns what the model sent into the entry the phone writes, attaching any pictures. */
    const buildEntry = async (input: MealInput, commandId: string) => {
      if (input.eaten_at) {
        const [date, time] = input.eaten_at.split('T');
        const [hour, minute] = time.split(':').map(Number);
        if (!isRealDate(date) || hour > 23 || minute > 59) return { error: 'eaten_at is not a real date and time.' };
        // The server does not know the user's time zone, so these bounds are a day generous.
        const today = new Date().toISOString().slice(0, 10);
        if (date > addDays(today, 1)) return { error: 'eaten_at is in the future.' };
        if (date < addDays(today, -31)) return { error: 'eaten_at is more than a month ago.' };
      }
      const round1 = (value: number) => Number(value.toFixed(1));
      // 4 kcal per gram of protein and carbohydrate, 9 per gram of fat.
      const kcal = (p: number, f: number, c: number) => Math.round(p * 4 + c * 4 + f * 9);

      const items = input.items?.map((food) => ({
        name: food.name,
        grams: food.grams === undefined ? null : Math.round(food.grams),
        protein_g: round1(food.protein_g),
        fat_g: round1(food.fat_g),
        carbs_g: round1(food.carbs_g),
        energy_kcal: Math.round(food.energy_kcal ?? kcal(food.protein_g, food.fat_g, food.carbs_g)),
        image_url: food.image_url,
        image_id: null as string | null,
      }));
      let description = input.description;
      let protein: number;
      let fat: number;
      let carbs: number;
      let energy: number;
      let estimated = false;
      if (items) {
        description ??= items.map((food) => food.name).join(', ').slice(0, 120);
        protein = items.reduce((sum, food) => sum + food.protein_g, 0);
        fat = items.reduce((sum, food) => sum + food.fat_g, 0);
        carbs = items.reduce((sum, food) => sum + food.carbs_g, 0);
        energy = items.reduce((sum, food) => sum + food.energy_kcal, 0);
        estimated = input.items!.some((food) => food.energy_kcal === undefined);
      } else {
        if (!description) return { error: 'Give a description, or the foods in items.' };
        protein = input.protein_g ?? 0;
        fat = input.fat_g ?? 0;
        carbs = input.carbs_g ?? 0;
        estimated = input.energy_kcal === undefined;
        energy = Math.round(input.energy_kcal ?? kcal(protein, fat, carbs));
      }
      if (protein + fat + carbs === 0 && energy === 0 && !items) return { error: 'Nothing to log: every value is zero.' };

      // Pictures are fetched now, while the link still works, and sealed for the phone.
      const pictures: { url: string; saved: boolean; reason?: string }[] = [];
      let mealImage: string | null = null;
      const wanted = [input.image_url, ...(items ?? []).map((food) => food.image_url)].filter((url): url is string => !!url);
      if (wanted.length > 0) {
        if (!(await reader.supports('images'))) {
          for (const url of wanted) pictures.push({ url, saved: false, reason: "the user's app is too old to show pictures" });
        } else {
          let budget = Math.min(MAX_IMAGES_PER_ENTRY, MAX_PENDING_IMAGES - (await reader.pendingImages()));
          const attach = async (url: string): Promise<string | null> => {
            if (budget <= 0) {
              pictures.push({ url, saved: false, reason: 'too many pictures at once' });
              return null;
            }
            const fetched = await fetchImage(url);
            if (typeof fetched === 'string') {
              pictures.push({ url, saved: false, reason: fetched });
              return null;
            }
            budget--;
            pictures.push({ url, saved: true });
            return reader.storeImage(commandId, fetched);
          };
          if (input.image_url) mealImage = await attach(input.image_url);
          for (const food of items ?? []) {
            if (food.image_url) food.image_id = await attach(food.image_url);
          }
        }
      }

      const entry = {
        description: description!,
        meal: input.meal ?? null,
        protein_g: round1(protein),
        fat_g: round1(fat),
        carbs_g: round1(carbs),
        energy_kcal: Math.round(energy),
        energy_estimated: estimated,
        eaten_at: input.eaten_at ?? null,
        image_id: mealImage,
        ...(items ? { items: items.map(({ image_url: _url, ...food }) => food) } : {}),
      };
      return { entry, pictures };
    };

    /** What the model is told back: the numbers, without internal ids. */
    const shown = (entry: Record<string, unknown>) => {
      const { image_id: _image, items, ...rest } = entry as { image_id?: unknown; items?: Record<string, unknown>[] };
      return { ...rest, ...(items ? { items: items.map(({ image_id: _id, ...food }) => food) } : {}) };
    };

    server.registerTool(
      'log_nutrition',
      {
        title: 'Log nutrition',
        description: [
          "Records one meal or snack into the user's Apple Health. This is the only way to get food into Apple Health. Nothing is recorded until you call it.",
          '',
          'When to call:',
          '- The user asks you to record, log, track, save or note down something they ate ("log my lunch", "记一下", "帮我记录"). Call it in that same turn, before you answer.',
          '- Do not wait for exact numbers. If the user gave none, estimate the weight of each food from the portion (or their photo), call the tool, then tell them the numbers you used.',
          '- If the user only mentions or asks about food without asking to record it, do not log it. Offer to, and log it if they say yes.',
          '- Never tell the user something is recorded unless this tool returned status "queued" for it.',
          '',
          'Rules:',
          '- Only log food the user says they ate. Never log on your own initiative.',
          '- One call per meal or snack, with each food in items. Name the meal in `meal` as you see fit.',
          '- Grams are for what was actually eaten, not per 100 g.',
          '- If you later correct this meal (other numbers, a food added or removed), call update_nutrition with the id this returns. Never log the same meal twice.',
          '- The entry reaches Apple Health when their iPhone next syncs, not instantly. Say so.',
        ].join('\n'),
        inputSchema: mealShape,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async (input) => {
        if (!(await reader.hasRoom())) return fail(QUEUE_FULL);
        const id = reader.newCommandId();
        const built = await buildEntry(input, id);
        if ('error' in built) return fail(built.error!);
        await reader.queue({ kind: 'nutrition', ...built.entry }, id);
        return json({
          status: 'queued',
          id,
          logged: shown(built.entry),
          ...(built.pictures.length ? { pictures: built.pictures } : {}),
          note: "This appears in Apple Health when the user's iPhone next syncs: usually within a few hours, or right away if they open the Vitals for AI app. To correct it, call update_nutrition with this id.",
        });
      },
    );

    server.registerTool(
      'update_nutrition',
      {
        title: 'Correct a logged meal',
        description: [
          'Replaces a meal an AI app logged with corrected contents. Use it when you or the user revise a meal you already logged, instead of logging it again.',
          '',
          'Rules:',
          '- Send the whole corrected meal, as you would to log_nutrition. Everything not sent is replaced, except eaten_at and the picture, which stay if you leave them out.',
          '- Only meals logged by an AI app can be changed. Meals the user added in the app cannot.',
          '- Only change a meal when the user asks or agrees. Tell them what changed.',
        ].join('\n'),
        inputSchema: { id: entryId, ...mealShape },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async ({ id: target, ...input }) => {
        if (!(await reader.supports('meals-v2'))) return fail(outdatedApp);
        if (!(await reader.hasRoom())) return fail(QUEUE_FULL);
        const id = reader.newCommandId();
        const built = await buildEntry(input, id);
        if ('error' in built) return fail(built.error!);
        await reader.queue({ kind: 'nutrition', entry_id: target, ...built.entry }, id);
        return json({
          status: 'queued',
          id: target,
          updated: shown(built.entry),
          ...(built.pictures.length ? { pictures: built.pictures } : {}),
          note: "The change reaches Apple Health when the user's iPhone next syncs.",
        });
      },
    );

    server.registerTool(
      'delete_nutrition',
      {
        title: 'Delete a logged meal',
        description: [
          'Removes a meal an AI app logged from Apple Health.',
          '',
          'Rules:',
          '- Only when the user asks for it, or confirms after you offer. Never to tidy up on your own.',
          '- Only meals logged by an AI app can be deleted this way. Meals the user added in the app cannot.',
        ].join('\n'),
        inputSchema: { id: entryId },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      },
      async ({ id: target }) => {
        if (!(await reader.supports('meals-v2'))) return fail(outdatedApp);
        if (!(await reader.hasRoom())) return fail(QUEUE_FULL);
        await reader.queue({ kind: 'nutrition_delete', entry_id: target });
        return json({
          status: 'queued',
          id: target,
          note: "The meal is removed from Apple Health when the user's iPhone next syncs.",
        });
      },
    );
  }
  return server;
}

/** Stateless Streamable HTTP: a fresh server per request, JSON responses, no sessions. */
export async function handleMcp(request: Request, store: Store, props: ConnectionProps): Promise<Response> {
  const server = buildServer(new Reader(store, props));
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}
