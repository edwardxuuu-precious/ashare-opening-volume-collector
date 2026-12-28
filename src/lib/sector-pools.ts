export type SectorRole = 'core' | 'hedge';

export type SectorPool = {
  readonly id: string;
  readonly name: string;
  readonly role: SectorRole;
  readonly description: string;
  readonly codes: readonly string[];
  readonly custom?: boolean;
};

export const SECTOR_POOLS_STORAGE_KEY = 'stock.sectors.pools.v1';

export const DEFAULT_SECTOR_POOLS: readonly SectorPool[] = [
  {
    id: 'nuclear',
    name: '核电核心',
    role: 'core',
    description: '可控核聚变、核电设备与核心配套（43只）',
    codes: [
      '300963',
      '301082',
      '301602',
      '301120',
      '301559',
      '600468',
      '000881',
      '300172',
      '300275',
      '301018',
      '300004',
      '301151',
      '301233',
      '301522',
      '301468',
      '301449',
      '301137',
      '301092',
      '301079',
      '301609',
      '300895',
      '300718',
      '300711',
      '300665',
      '300470',
      '300215',
      '300159',
      '002735',
      '002724',
      '002438',
      '002366',
      '002364',
      '002339',
      '002318',
      '002272',
      '002255',
      '002248',
      '002130',
      '001280',
      '001208',
      '000777',
      '000533',
      '000037',
    ],
  },
  {
    id: 'cpo',
    name: 'CPO 与算力',
    role: 'core',
    description: '光模块三剑客、PCB/算力硬件与科创半导体ETF（8只）',
    codes: [
      '300502',
      '300308',
      '300394',
      '300476',
      '300684',
      '300604',
      '300366',
      '588170',
    ],
  },
  {
    id: 'digital',
    name: '数字货币 / 信创',
    role: 'core',
    description: '数字货币、密码安全、信创软件与金融科技（9只）',
    codes: [
      '300386',
      '300579',
      '300674',
      '002104',
      '300075',
      '300465',
      '300468',
      '300339',
      '002212',
    ],
  },
  {
    id: 'robot',
    name: '机器人 / 汽车',
    role: 'core',
    description: '机器人核心部件与轻量化汽车链（6只）',
    codes: ['301229', '301413', '300969', '300718', '002101', '603926'],
  },
  {
    id: 'pharma',
    name: '核心医药',
    role: 'core',
    description: '创新药、CXO与医疗器械弹性标的（8只）',
    codes: [
      '301080',
      '301047',
      '300642',
      '300363',
      '300676',
      '301520',
      '300534',
      '300434',
    ],
  },
  {
    id: 'hedge',
    name: '避险反指风向标',
    role: 'hedge',
    description: '银行/高股息/中字头权重：齐红偏避险、回落利好题材（9只）',
    codes: [
      '601766',
      '601288',
      '601398',
      '000333',
      '600941',
      '601857',
      '600028',
      '600519',
      '601088',
    ],
  },
];

export function uniquePoolCodes(pools: readonly SectorPool[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const pool of pools) {
    for (const code of pool.codes) {
      if (!seen.has(code)) {
        seen.add(code);
        out.push(code);
      }
    }
  }
  return out;
}

export function parseCodeInput(
  raw: string,
  validCodes?: ReadonlySet<string>,
): { accepted: string[]; invalid: string[] } {
  const tokens = raw
    .split(/[\s,，;；、|\n\r\t]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const accepted: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    if (!/^\d{6}$/.test(token)) {
      invalid.push(token);
      continue;
    }
    if (validCodes && !validCodes.has(token)) {
      invalid.push(token);
      continue;
    }
    accepted.push(token);
  }
  return { accepted, invalid };
}

export function sanitizeStoredPools(
  raw: unknown,
  validCodes?: ReadonlySet<string>,
): readonly SectorPool[] {
  if (!Array.isArray(raw) || raw.length === 0) return DEFAULT_SECTOR_POOLS;
  const pools: SectorPool[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    const role: SectorRole = obj.role === 'hedge' ? 'hedge' : 'core';
    const description =
      typeof obj.description === 'string' ? obj.description.trim() : '';
    if (!id || !name || seenIds.has(id) || !Array.isArray(obj.codes)) continue;
    const codes: string[] = [];
    const seenCode = new Set<string>();
    for (const rawCode of obj.codes) {
      if (typeof rawCode !== 'string') continue;
      const code = rawCode.trim();
      if (!/^\d{6}$/.test(code) || seenCode.has(code)) continue;
      if (validCodes && !validCodes.has(code)) continue;
      seenCode.add(code);
      codes.push(code);
    }
    if (!codes.length) continue;
    seenIds.add(id);
    pools.push({
      id,
      name: name.slice(0, 32),
      role,
      description: description.slice(0, 100),
      codes,
      custom: Boolean(obj.custom),
    });
  }
  if (!pools.some((p) => p.role === 'core')) return DEFAULT_SECTOR_POOLS;
  if (!pools.some((p) => p.role === 'hedge')) {
    const defaultHedge = DEFAULT_SECTOR_POOLS.find((p) => p.role === 'hedge');
    if (defaultHedge) pools.push(defaultHedge);
  }
  return pools;
}

export function loadStoredPools(
  validCodes?: ReadonlySet<string>,
): readonly SectorPool[] {
  if (typeof window === 'undefined') return DEFAULT_SECTOR_POOLS;
  try {
    const raw = window.localStorage.getItem(SECTOR_POOLS_STORAGE_KEY);
    if (!raw) return DEFAULT_SECTOR_POOLS;
    return sanitizeStoredPools(JSON.parse(raw), validCodes);
  } catch {
    return DEFAULT_SECTOR_POOLS;
  }
}

export function saveStoredPools(pools: readonly SectorPool[]): boolean {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(SECTOR_POOLS_STORAGE_KEY, JSON.stringify(pools));
    return true;
  } catch {
    return false;
  }
}

export function exportPoolsJson(pools: readonly SectorPool[]): string {
  return JSON.stringify(
    {
      schema: 'stock.sectors.pools.v1',
      pools: pools.map((p) => ({
        id: p.id,
        name: p.name,
        role: p.role,
        description: p.description,
        codes: [...p.codes],
        custom: Boolean(p.custom),
      })),
    },
    null,
    2,
  );
}

export function importPoolsJson(
  rawText: string,
  validCodes?: ReadonlySet<string>,
): { ok: true; pools: readonly SectorPool[] } | { ok: false; error: string } {
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {
        ok: false,
        error: '导入 JSON 必须为包含 schema 与 pools 字段的对象。',
      };
    const root = parsed as Record<string, unknown>;
    if (root.schema !== 'stock.sectors.pools.v1')
      return {
        ok: false,
        error: 'JSON schema 版本不匹配（期望 stock.sectors.pools.v1）。',
      };
    if (!Array.isArray(root.pools) || root.pools.length === 0)
      return { ok: false, error: 'JSON 中未找到非空的 pools 数组。' };

    const validated: SectorPool[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < root.pools.length; i++) {
      const item = root.pools[i];
      if (!item || typeof item !== 'object' || Array.isArray(item))
        return { ok: false, error: `第 ${i + 1} 个板块条目格式无效。` };
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? obj.id.trim() : '';
      const name = typeof obj.name === 'string' ? obj.name.trim() : '';
      if (!id || !name)
        return { ok: false, error: `第 ${i + 1} 个板块缺少有效的 id 或 name。` };
      if (seenIds.has(id))
        return { ok: false, error: `板块 id 重复：${id}。` };
      if (obj.role !== 'core' && obj.role !== 'hedge')
        return {
          ok: false,
          error: `板块「${name}」的 role 无效（仅允许 core 或 hedge）。`,
        };
      if (!Array.isArray(obj.codes) || obj.codes.length === 0)
        return { ok: false, error: `板块「${name}」缺少非空 codes 数组。` };
      const description =
        typeof obj.description === 'string' ? obj.description.trim() : '';
      const codes: string[] = [];
      const seenCode = new Set<string>();
      for (const rawCode of obj.codes) {
        if (typeof rawCode !== 'string')
          return { ok: false, error: `板块「${name}」存在非字符串代码。` };
        const code = rawCode.trim();
        if (!/^\d{6}$/.test(code))
          return { ok: false, error: `板块「${name}」存在非法 6 位代码：${code}。` };
        if (validCodes && !validCodes.has(code))
          return {
            ok: false,
            error: `板块「${name}」包含不在已发布清单中的代码：${code}。`,
          };
        if (!seenCode.has(code)) {
          seenCode.add(code);
          codes.push(code);
        }
      }
      seenIds.add(id);
      validated.push({
        id,
        name: name.slice(0, 32),
        role: obj.role,
        description: description.slice(0, 100),
        codes,
        custom: Boolean(obj.custom),
      });
    }
    if (!validated.some((p) => p.role === 'core'))
      return { ok: false, error: '导入配置中至少需要包含 1 个核心板块（role=core）。' };
    if (!validated.some((p) => p.role === 'hedge')) {
      const defaultHedge = DEFAULT_SECTOR_POOLS.find((p) => p.role === 'hedge');
      if (defaultHedge) validated.push(defaultHedge);
    }
    return { ok: true, pools: validated };
  } catch {
    return { ok: false, error: 'JSON 格式无法解析，请检查内容。' };
  }
}

export function resetStoredPools(): {
  readonly ok: boolean;
  readonly pools: readonly SectorPool[];
} {
  let ok = true;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(SECTOR_POOLS_STORAGE_KEY);
    } catch {
      ok = false;
    }
  }
  return { ok, pools: DEFAULT_SECTOR_POOLS };
}
