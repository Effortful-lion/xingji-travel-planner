import type { TripParty } from '../../../shared/protocol.ts';

/** 中文数字计数词（配合 NUM_TOKEN 解析 "两大一小"、"一家三口"） */
const CN_DIGIT: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

const NUM_TOKEN = '\\d{1,3}|十[一二三四五六七八九]?|[一二两三四五六七八九]';

/** 儿童/老人的年龄分界（与景区通用票档一致：15 岁以下、65 岁及以上） */
const CHILD_MAX_AGE = 14;
const SENIOR_MIN_AGE = 65;

function tokenToNumber(token?: string): number | null {
  const t = (token || '').trim();
  if (!t) return null;
  if (/^\d{1,3}$/.test(t)) return Number(t);
  if (t.startsWith('十')) return 10 + (t.length > 1 ? CN_DIGIT[t.slice(1)] ?? 0 : 0);
  return CN_DIGIT[t] ?? null;
}

function clampPartyCount(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(30, Math.round(n)));
}

/** 对话里出现"人数/同行"类表述时才允许触发人数改写，避免把普通问句里的数字误当同行人数 */
const PARTY_ADJUST_RE =
  /(?:人数|同行|结伴|一共|总共|一家|全家|我们(?:这边|这次|一共)?(?:是|有|就)?\s*(?:\d|[一二两三四五六七八九十])|带(?:着|上)?(?:老人|孩子|小孩|父母|爸妈|娃)|(?:改成|改为|调整为|变成)\s*(?:\d|[一二两三四五六七八九十])\s*(?:个|位|名)?\s*人|(?:\d|[一二两三四五六七八九十])\s*(?:个|位|名)?\s*(?:大人|成人|小孩|孩子|儿童|老人|长者))/;

/**
 * 从自由文本解析同行人员构成（"2大1小，孩子6岁，还带两位70岁老人"）。
 * 解析不出任何人数信号时返回 undefined，由调用方按 1 人处理。
 */
export function parsePartyFromFreeText(text?: string): TripParty | undefined {
  const raw = (text || '').trim();
  if (!raw) return undefined;
  const src = raw.replace(/\s+/g, '');

  const firstCount = (re: RegExp): number | null => {
    const m = re.exec(src);
    return m ? tokenToNumber(m[1]) : null;
  };

  // "2大1小" / "两个大人一个孩子" / "3 位成人"
  const explicitAdults = firstCount(
    new RegExp(`(${NUM_TOKEN})(?:位|个|名)?(?:大人|成人|成年人|大(?![人家众]))`)
  );
  const explicitChildren = firstCount(
    new RegExp(`(${NUM_TOKEN})(?:位|个|名)?(?:小孩|孩子|儿童|小朋友|宝宝|娃|小(?![时吃众]))`)
  );
  const explicitSeniors = firstCount(
    new RegExp(`(${NUM_TOKEN})(?:位|个|名)?(?:老人|长者|老年人|老年|长辈)`)
  );
  // "共 4 人" / "一家三口" / "两个人"
  const explicitTotal = firstCount(new RegExp(`(${NUM_TOKEN})(?:个)?(?:人|位|口)(?![岁年])`));

  // 年龄："孩子6岁"、"70岁老人"、"35岁"
  const ages: number[] = [];
  const ageRe = new RegExp(`(${NUM_TOKEN})岁`, 'g');
  let ageMatch: RegExpExecArray | null;
  while ((ageMatch = ageRe.exec(src)) !== null) {
    const age = tokenToNumber(ageMatch[1]);
    if (age !== null && age > 0 && age < 110) ages.push(age);
  }

  let adults = explicitAdults ?? 0;
  let children = explicitChildren ?? 0;
  let seniors =
    explicitSeniors ??
    (/(?:父母|爸妈|双亲|公婆|岳父|岳母)/.test(src)
      ? 2
      : /(?:老人|长者|长辈|爷爷|奶奶|外公|外婆)/.test(src)
        ? 1
        : 0);

  const childAges = ages.filter((a) => a <= CHILD_MAX_AGE);
  const seniorAges = ages.filter((a) => a >= SENIOR_MIN_AGE);
  const adultAges = ages.filter((a) => a > CHILD_MAX_AGE && a < SENIOR_MIN_AGE);

  if (children === 0 && childAges.length > 0) children = childAges.length;
  if (seniors === 0 && seniorAges.length > 0) seniors = seniorAges.length;
  // 只在未显式给出成人数时用年龄补齐，避免 "2大1小，我35岁" 被算成 3 位成人
  if (adults === 0 && adultAges.length > 0) adults = adultAges.length;

  const total = explicitTotal ?? 0;
  const declared = adults + children + seniors;
  if (total > declared) adults += total - declared;
  if (adults + children + seniors === 0) return undefined;

  // "带老人/带孩子"未给出成人数时按常见出行补足陪同成人
  if (adults === 0) {
    adults = /(?:带|陪|一家|全家|我们)/.test(src) ? 2 : 1;
  }

  return {
    adults: clampPartyCount(adults),
    children: clampPartyCount(children),
    seniors: clampPartyCount(seniors),
    ...(childAges.length > 0 ? { child_ages: childAges.slice(0, 10) } : {}),
    raw_text: raw.slice(0, 60),
  };
}

/** 对话中的人数改写指令（"改成4人"、"我们一家三口"、"带两个老人"） */
export function detectPartyAdjustment(message?: string): TripParty | undefined {
  const text = (message || '').trim();
  if (!text || !PARTY_ADJUST_RE.test(text)) return undefined;
  return parsePartyFromFreeText(text);
}

/** 预算折算用的总人数（门票/餐饮/公共交通按此乘算） */
export function partyHeadcount(party?: TripParty): number {
  if (!party) return 1;
  const total = (party.adults || 0) + (party.children || 0) + (party.seniors || 0);
  return Math.max(1, Math.min(30, Math.round(total)));
}

/** 住宿房间数：按 2 人 1 间，12 岁以下儿童默认与成人同住不单独占床 */
export function partyRoomCount(party?: TripParty): number {
  if (!party) return 1;
  const agedChildren =
    party.child_ages?.filter((a) => Number.isFinite(a) && a >= 12).length ?? 0;
  const bedUsers =
    (party.adults || 0) + (party.seniors || 0) + Math.min(party.children || 0, agedChildren);
  return Math.max(1, Math.ceil(bedUsers / 2));
}

/** 给用户看的人数说明，如 "2 成人 + 1 儿童" */
export function describeParty(party?: TripParty): string {
  if (!party) return '';
  const parts: string[] = [];
  if (party.adults) parts.push(`${party.adults} 成人`);
  if (party.children) parts.push(`${party.children} 儿童`);
  if (party.seniors) parts.push(`${party.seniors} 老人`);
  return parts.join(' + ');
}
