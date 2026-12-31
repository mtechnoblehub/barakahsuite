export interface ShiftRule {
  startTime: string; // "HH:MM"
  endTime: string; // "HH:MM"
  graceMinutes: number;
  workingDays: number[]; // ISO 1=Mon .. 7=Sun
}

export function parseHm(hm: string): number {
  const [h, m] = hm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** A shift that ends the next morning. */
export const isOvernight = (s: ShiftRule) => parseHm(s.endTime) < parseHm(s.startTime);

const DAY_MINUTES = 24 * 60;

/** Minutes past midnight at which one work day of a night shift gives way to the next: halfway through the time off. */
export function dayBoundary(s: ShiftRule): number {
  if (!isOvernight(s)) return 0;
  const end = parseHm(s.endTime);
  return end + Math.floor((parseHm(s.startTime) - end) / 2);
}

/** The work day a moment belongs to, in Lagos: on a night shift, the small hours belong to the day before. */
export function attendanceDay(s: ShiftRule, at: Date): string {
  const wat = new Date(at.getTime() + 60 * 60_000);
  const minute = wat.getUTCHours() * 60 + wat.getUTCMinutes();
  if (isOvernight(s) && minute < parseHm(s.endTime)) wat.setUTCDate(wat.getUTCDate() - 1);
  return wat.toISOString().slice(0, 10);
}

/** SQL for the days someone works: their own shift, else the company's usual one, else Monday to Friday. */
export const workingDaysOf = (employeeId: string) =>
  `COALESCE((SELECT sh.working_days FROM employees we JOIN shifts sh ON sh.id = we.shift_id WHERE we.id = ${employeeId}),
            (SELECT sh.working_days FROM shifts sh WHERE sh.is_default AND sh.is_active LIMIT 1),
            '{1,2,3,4,5}'::smallint[])`;

export function countWorkingDays(
  startDate: string,
  endDate: string,
  workingDays: number[] = [1, 2, 3, 4, 5],
): number {
  const allowed = new Set(workingDays);
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return 0;
  let count = 0;
  for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const isoDay = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
    if (allowed.has(isoDay)) count++;
  }
  return count;
}

export function evaluateAttendance(
  shift: ShiftRule,
  clockIn: Date | null,
  clockOut: Date | null,
): {
  status: 'present' | 'late' | 'absent' | 'half_day';
  lateMinutes: number;
  workedMinutes: number;
  overtimeMinutes: number;
} {
  if (!clockIn) {
    return { status: 'absent', lateMinutes: 0, workedMinutes: 0, overtimeMinutes: 0 };
  }
  // Convert UTC instant to West Africa Time (UTC+1, Nigeria has no DST).
  const toLagosMinutes = (dt: Date) => {
    const wat = new Date(dt.getTime() + 60 * 60 * 1000);
    return wat.getUTCHours() * 60 + wat.getUTCMinutes();
  };

  const shiftStart = parseHm(shift.startTime);
  const shiftEnd = parseHm(shift.endTime);
  const shiftDuration = shiftEnd - shiftStart + (isOvernight(shift) ? DAY_MINUTES : 0);

  let inMin = toLagosMinutes(clockIn);
  // after midnight on a night shift is late, not early
  if (isOvernight(shift) && inMin < shiftEnd) inMin += DAY_MINUTES;
  const lateThreshold = shiftStart + shift.graceMinutes;
  const lateMinutes = inMin > lateThreshold ? inMin - shiftStart : 0;

  let workedMinutes = 0;
  let overtimeMinutes = 0;
  if (clockOut && clockOut.getTime() > clockIn.getTime()) {
    workedMinutes = Math.round((clockOut.getTime() - clockIn.getTime()) / 60_000);
    if (shiftDuration > 0 && workedMinutes > shiftDuration) {
      overtimeMinutes = workedMinutes - shiftDuration;
    }
  }

  let status: 'present' | 'late' | 'half_day' = lateMinutes > 0 ? 'late' : 'present';
  if (clockOut && shiftDuration > 0 && workedMinutes > 0 && workedMinutes < shiftDuration / 2) {
    status = 'half_day';
  }

  return { status, lateMinutes, workedMinutes, overtimeMinutes };
}

export function maskBankAccount(no: string | null | undefined): string | null {
  if (!no) return null;
  const digits = no.replace(/\s+/g, '');
  if (digits.length <= 4) return digits;
  return `${'*'.repeat(digits.length - 4)}${digits.slice(-4)}`;
}
