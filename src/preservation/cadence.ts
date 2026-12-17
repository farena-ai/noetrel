import { zonedParts, zonedToUtc } from '../planner.ts';

export function stepRule(expr: string) {
  const minute = /^\*\/(15|20|30) \* \* \* \*$/.exec(expr.trim());
  if (minute) return { unit: 'minute' as const, n: Number(minute[1]) };
  const day = /^(\d{1,2}) (\d{1,2}) \*\/(\d{1,2}) \* \*$/.exec(expr.trim());
  if (day && +day[1] < 60 && +day[2] < 24 && +day[3] > 0 && +day[3] < 32) return { unit: 'day' as const, n: +day[3], h: +day[2], mi: +day[1] };
  return undefined;
}

// Cron day-of-month steps reset on the first of each month. Do not replace them with fixed durations.
export function steppedNext(rule: NonNullable<ReturnType<typeof stepRule>>, zone: string, now: number) {
  if (rule.unit === 'minute') {
    const start = Math.floor(now / 60000) * 60000;
    for (let i = 1; i <= 120; i++) {
      const next = start + i * 60000;
      if (zonedParts(new Date(next), zone).mi % rule.n === 0) return next;
    }
  } else {
    const { y, mo, d } = zonedParts(new Date(now), zone);
    for (let i = 0; i <= 64; i++) {
      const date = new Date(Date.UTC(y, mo - 1, d + i));
      const day = date.getUTCDate();
      if ((day - 1) % rule.n) continue;
      const at = zonedToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, day, rule.h, rule.mi, zone);
      const check = zonedParts(at, zone);
      if (at.getTime() > now && check.h === rule.h && check.mi === rule.mi && check.d === day) return at.getTime();
    }
  }
  throw Error('Unresolved calendar step');
}
