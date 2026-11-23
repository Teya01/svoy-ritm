import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planWeek, defaultSettings, zonedDateTime, localDate, localTime, addDays, startOfWeek } from '../public/scheduler.mjs';

const zone = 'Asia/Novosibirsk';
const weekStart = '2026-11-23';
const at = (date, time, tz = zone) => zonedDateTime(date, time, tz);
const now = at(weekStart, '00:00');
const plan = options => planWeek({ weekStart, now, ...options });
const minutes = event => (Date.parse(event.end) - Date.parse(event.start)) / 60000;
const assigned = result => result.events.filter(e => e.taskId);
const task = (id, duration, extra = {}) => ({ id, title: id, category: 'work', minutes: duration, priority: 'medium', ...extra });
const lecture = (id, date, time, length = 90, extra = {}) => {
  const start = at(date, time, 'Europe/Moscow');
  return { id, title: id, start, end: new Date(Date.parse(start) + length * 60000).toISOString(),
    sourceTimezone: 'Europe/Moscow', type: 'lecture', recordingUrl: 'https://example.org/recording', ...extra };
};
const assertNoOverlap = events => {
  const sorted = [...events].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  for (let i = 1; i < sorted.length; i++) assert.ok(Date.parse(sorted[i - 1].end) <= Date.parse(sorted[i].start), `${sorted[i - 1].title} overlaps ${sorted[i].title}`);
};

test('explicit zones survive midnight and calendar/year boundaries', () => {
  const time = at('2026-12-31', '21:10', 'Europe/Moscow');
  assert.equal(localDate(time, zone), '2027-01-01');
  assert.equal(localTime(time, zone), '01:10');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(startOfWeek('2027-01-01'), '2026-12-28');
  assert.throws(() => at('2026-02-30', '10:00'), RangeError);
  assert.throws(() => at('2026-11-23', '25:00'), RangeError);
});

test('13–22 with an hour lunch reserves exactly 480 minutes each weekday', () => {
  const result = plan({ tasks: [task('full-monday', 480, { deadline: at(weekStart, '22:00') })] });
  assert.equal(result.stats.capacityWorkMinutes, 2400);
  assert.deepEqual(result.stats.workByDay.map(d => d.capacityMinutes), [480, 480, 480, 480, 480]);
  const work = assigned(result);
  assert.equal(work.reduce((n, e) => n + minutes(e), 0), 480);
  assert.equal(result.unscheduled.length, 0);
  for (const event of work) {
    assert.equal(localDate(event.start, zone), weekStart);
    const from = localTime(event.start, zone), to = localTime(event.end, zone);
    assert.ok((from >= '13:00' && to <= '14:00') || (from >= '15:00' && to <= '22:00'));
  }
  assertNoOverlap(result.events);
});

test('work overload remains explicitly unallocated, never spills to evenings or weekends', () => {
  const result = plan({ tasks: [task('too-much', 3000)] });
  assert.equal(result.stats.scheduledWorkMinutes, 2400);
  assert.equal(result.unscheduled[0].remainingMinutes, 600);
  assert.equal(result.unscheduled[0].reason, 'work_capacity');
  assert.ok(assigned(result).every(e => localDate(e.start, zone) <= '2026-11-27'));
  assertNoOverlap(result.events);
});

test('workdays are configurable, with weekend home/rest commitments counted as conflicts', () => {
  const result = plan({ settings: { workDays: [6] } });
  assert.equal(result.stats.capacityWorkMinutes, 480);
  assert.equal(result.stats.workByDay[0].date, '2026-11-28');
  assert.equal(result.stats.fixedWorkConflictMinutes, 180);
  assert.ok(result.conflicts.some(c => c.type === 'work_conflict'));
  assertNoOverlap(result.events);
});

test('19:40 is deferred by the disclosed inclusive default; strict cutoff remains available', () => {
  const item = lecture('at-cutoff', weekStart, '19:40');
  const inclusive = plan({ lectures: [item] });
  const replays = assigned(inclusive);
  assert.equal(replays.reduce((n, e) => n + minutes(e), 0), 90);
  assert.ok(replays.every(e => e.source === 'replay' && localDate(e.start, zone) === '2026-11-24'));
  assert.equal(localTime(replays[0].start, zone), '07:30');
  const strict = plan({ lectures: [item], settings: { replayInclusive: false } });
  assert.equal(assigned(strict).length, 0);
  assert.ok(strict.events.some(e => e.source === 'lecture'));
  assert.ok(strict.conflicts.some(c => c.type === 'sleep_conflict'));
});

test('late Moscow lectures replay the next source calendar day, without a second day shift', () => {
  const result = plan({ lectures: [lecture('late', weekStart, '21:10')] });
  assert.ok(assigned(result).every(e => localDate(e.start, zone) === '2026-11-24'));
  assert.ok(!result.events.some(e => e.source === 'lecture'));
  const acrossYear = planWeek({ weekStart: '2026-12-28', now: at('2026-12-28', '00:00'),
    lectures: [lecture('new-year', '2026-12-31', '21:10')] });
  assert.ok(assigned(acrossYear).every(e => localDate(e.start, zone) === '2027-01-01'));
});

test('previous Sunday produces a Monday replay; next Sunday is counted for the next week', () => {
  const result = plan({ lectures: [lecture('previous', '2026-11-22', '21:10'), lecture('next', '2026-11-29', '21:10')] });
  assert.ok(assigned(result).every(e => e.taskId === 'replay:previous' && localDate(e.start, zone) === weekStart));
  assert.equal(result.stats.nextWeekReplayCount, 1);
});

test('seminars and exams are retained live even after the lecture cutoff', () => {
  const result = plan({ lectures: [lecture('seminar', weekStart, '21:10', 60, { type: 'seminar' }),
    lecture('exam', '2026-11-24', '21:10', 60, { type: 'exam', category: 'growth' })] });
  assert.equal(result.events.filter(e => e.source === 'lecture').length, 2);
  assert.equal(assigned(result).length, 0);
  assert.equal(result.conflicts.filter(c => c.type === 'sleep_conflict').length, 2);
  assert.equal(result.events.find(e => e.meta?.lectureId === 'exam').category, 'growth');
});

test('unavailable recordings are identified instead of claiming attendance or access', () => {
  const result = plan({ lectures: [lecture('await-recording', weekStart, '21:10', 90, { recordingUrl: undefined })] });
  assert.ok(result.conflicts.some(c => c.type === 'recording_missing' && c.severity === 'info'));
  assert.ok(assigned(result).every(e => e.meta.recordingConfirmed === false && e.completed === false));
});

test('overloaded replay morning does not silently move to a different day', () => {
  const result = plan({ lectures: [lecture('long', weekStart, '21:10', 360)] });
  assert.ok(assigned(result).every(e => localDate(e.start, zone) === '2026-11-24' && localTime(e.end, zone) <= '12:40'));
  assert.equal(result.unscheduled[0].reason, 'replay_morning_full');
  assert.equal(result.unscheduled[0].remainingMinutes, 100);
});

test('live study removes occupied work capacity and reports the eight-hour shortfall', () => {
  const result = plan({ lectures: [lecture('live', weekStart, '13:00', 90)],
    tasks: [task('monday-work', 480, { deadline: at(weekStart, '22:00') })] });
  assert.equal(result.stats.fixedWorkConflictMinutes, 90);
  assert.equal(result.stats.scheduledWorkMinutes, 390);
  assert.equal(result.unscheduled[0].remainingMinutes, 90);
  assert.ok(result.conflicts.some(c => c.type === 'work_conflict' && c.minutes === 90));
  assertNoOverlap(result.events);
});

test('homework cannot use empty work capacity, sleep, or the fixed 11:00 activity', () => {
  const result = plan({ tasks: [task('homework', 600, { category: 'study', deadline: at(weekStart, '23:00') })] });
  for (const event of assigned(result)) {
    assert.ok(localTime(event.start, zone) >= '07:30');
    assert.ok(localTime(event.end, zone) <= '13:00');
  }
  assertNoOverlap(result.events);
  assert.ok(result.unscheduled[0].remainingMinutes > 0);
});

test('precise intraday deadlines are respected, including small final task remainders', () => {
  const result = plan({ tasks: [task('homework', 73, { category: 'study', deadline: at(weekStart, '08:43') })] });
  const blocks = assigned(result);
  assert.equal(blocks.reduce((n, e) => n + minutes(e), 0), 73);
  assert.equal(blocks.at(-1).end, at(weekStart, '08:43'));
  assert.equal(result.unscheduled.length, 0);
  const expired = plan({ now: at(weekStart, '09:00'), tasks: [task('expired', 30, { deadline: at(weekStart, '08:59') })] });
  assert.equal(assigned(expired).length, 0);
  assert.equal(expired.unscheduled[0].reason, 'deadline_passed');
});

test('midweek urgent insertion preserves elapsed/completed allocations and never starts in the past', () => {
  const first = plan({ tasks: [task('original', 900, { priority: 'low' })] });
  const monday = assigned(first).filter(e => localDate(e.start, zone) === weekStart);
  const current = at('2026-11-24', '16:00');
  const next = plan({ now: current, existingEvents: first.events, completedIds: monday.map(e => e.id),
    tasks: [task('original', 900, { priority: 'low' }), task('urgent', 60, { priority: 'high', deadline: at('2026-11-24', '18:00') })] });
  for (const event of monday) {
    const saved = next.events.find(e => e.id === event.id);
    assert.ok(saved);
    assert.equal(saved.start, event.start);
    assert.equal(saved.end, event.end);
    assert.equal(saved.completed, true);
  }
  const urgent = assigned(next).filter(e => e.taskId === 'urgent');
  assert.equal(urgent.reduce((n, e) => n + minutes(e), 0), 60);
  assert.ok(urgent.every(e => Date.parse(e.start) >= Date.parse(current) && e.end <= at('2026-11-24', '18:00')));
  assert.ok(assigned(next).filter(e => !e.preserved).every(e => Date.parse(e.start) >= Date.parse(current)));
  assertNoOverlap(next.events);
});

test('deadline first, then priority, and done tasks never get duplicated', () => {
  const result = plan({ tasks: [task('low', 50, { priority: 'low', deadline: at(weekStart, '22:00') }),
    task('high', 50, { priority: 'high', deadline: at(weekStart, '22:00') }), task('done', 100, { status: 'done' })] });
  assert.equal(assigned(result)[0].taskId, 'high');
  assert.ok(!assigned(result).some(e => e.taskId === 'done'));
  const earlier = plan({ tasks: [task('urgent-later', 50, { priority: 'high', deadline: at('2026-11-24', '22:00') }),
    task('due-today', 50, { priority: 'low', deadline: at(weekStart, '22:00') })] });
  assert.equal(assigned(earlier)[0].taskId, 'due-today');
});

test('group selection avoids importing both groups and optional events are opt-in', () => {
  const input = [lecture('group1', weekStart, '13:00', 60, { group: '1' }),
    lecture('group2', weekStart, '13:00', 60, { group: '2' }),
    lecture('optional', weekStart, '15:00', 60, { optional: true })];
  const noGroup = plan({ lectures: input });
  assert.equal(noGroup.events.filter(e => e.source === 'lecture').length, 0);
  assert.equal(noGroup.conflicts.filter(c => c.type === 'group_required').length, 1);
  const selected = plan({ settings: { studyGroup: '2', includeOptional: true }, lectures: input });
  assert.deepEqual(selected.events.filter(e => e.source === 'lecture').map(e => e.meta.lectureId), ['group2', 'optional']);
});

test('pinned events survive replanning and violations remain visible', () => {
  const pinned = { id: 'pin', taskId: 'pinned-task', title: 'Pinned', category: 'work', source: 'task',
    start: at(weekStart, '12:00'), end: at(weekStart, '12:30'), pinned: true, fixed: false };
  const result = plan({ existingEvents: [pinned], tasks: [task('pinned-task', 30)] });
  assert.equal(assigned(result).length, 1);
  assert.equal(assigned(result)[0].id, 'pin');
  assert.ok(result.conflicts.some(c => c.type === 'outside_work_hours'));
});

test('all routine IDs are stable and activity, chores, family and protected Saturday time exist', () => {
  const one = plan({});
  const two = plan({ completedIds: ['routine:2026-11-23:exercise'] });
  assert.deepEqual(one.events.map(e => e.id), two.events.map(e => e.id));
  assert.equal(two.events.find(e => e.id === 'routine:2026-11-23:exercise').completed, true);
  assert.equal(one.events.filter(e => e.meta?.routine === 'exercise').length, 7);
  assert.equal(one.events.filter(e => e.meta?.routine === 'family').length, 7);
  assert.equal(one.events.find(e => e.meta?.routine === 'free-time').durationMinutes, 180);
  assert.equal(one.events.filter(e => e.meta?.routine?.startsWith('meal-prep')).reduce((n, e) => n + minutes(e), 0), 210);
  assert.equal(defaultSettings.workDays.length, 5);
});

test('invalid source durations and invalid tasks are explicit, not silently accepted', () => {
  const result = plan({ lectures: [{ id: 'bad', title: 'Bad', start: '2026-11-23T12:00:00Z', end: '2026-11-23T11:00:00Z' }],
    tasks: [task('negative', -20), task('invalid-date', 20, { deadline: 'tomorrow' })] });
  assert.equal(result.unscheduled.length, 2);
  assert.ok(result.conflicts.some(c => c.type === 'invalid_source'));
  assert.equal(assigned(result).length, 0);
});

test('unknown class types remain live and source rows removed on sync do not allocate time', () => {
  const result = plan({ lectures: [lecture('unknown-type', weekStart, '21:10', 80, { type: 'class' }),
    lecture('removed', weekStart, '21:10', 80, { sourceMissing: true })],
    tasks: [task('removed-task', 120, { sourceMissing: true })] });
  assert.equal(result.events.filter(e => e.source === 'lecture').length, 1);
  assert.equal(result.events.find(e => e.source === 'lecture').meta.lectureId, 'unknown-type');
  assert.equal(assigned(result).length, 0);
  assert.equal(result.unscheduled[0].reason, 'source_missing');
  assert.equal(result.conflicts.filter(c => c.type === 'source_missing').length, 2);
});

test('homework group filters follow the same selection as lectures', () => {
  const grouped = [task('g1', 30, { category: 'study', group: '1' }), task('g2', 30, { category: 'study', group: '2' })];
  const unset = plan({ tasks: grouped });
  assert.equal(assigned(unset).length, 0);
  assert.ok(unset.conflicts.some(c => c.type === 'group_required'));
  const selected = plan({ settings: { studyGroup: '1' }, tasks: grouped });
  assert.ok(assigned(selected).every(e => e.taskId === 'g1'));
});

test('real imported schedule: no assigned work overlaps live classes and deadlines remain exact', () => {
  const snapshot = JSON.parse(readFileSync(new URL('../data/schedule-snapshot.json', import.meta.url), 'utf8'));
  const current = at('2026-11-24', '07:00');
  const originalTasks = snapshot.tasks.map(t => ({ ...t }));
  const data = plan({ now: current, settings: { studyGroup: '1' }, lectures: snapshot.lectures,
    tasks: [...originalTasks, task('test-work', 1900, { deadline: at('2026-11-27', '22:00') })] });
  const work = assigned(data).filter(e => e.category === 'work');
  const fixed = data.events.filter(e => e.fixed && e.source !== 'work-capacity');
  for (const block of work) {
    assert.ok(Date.parse(block.start) >= Date.parse(current));
    for (const hard of fixed) assert.ok(Date.parse(block.end) <= Date.parse(hard.start) || Date.parse(hard.end) <= Date.parse(block.start));
  }
  for (const block of assigned(data)) {
    const original = originalTasks.find(t => t.id === block.taskId);
    if (original?.deadline) assert.ok(Date.parse(block.end) <= Date.parse(original.deadline));
  }
  assert.deepEqual(snapshot.tasks, originalTasks, 'Planning must not mutate imported source rows');
  const expired = originalTasks.filter(t => t.deadline && Date.parse(t.deadline) < Date.parse(current));
  for (const expiredTask of expired) {
    assert.ok(!assigned(data).some(e => e.taskId === expiredTask.id));
    assert.ok(data.unscheduled.some(e => e.taskId === expiredTask.id && e.reason === 'deadline_passed'));
  }
  assert.ok(data.conflicts.some(c => c.type === 'sleep_conflict'), 'Real late live seminars need an explicit decision');
});

test('changed wake time protects sleep from both replays and early configured work', () => {
  const later = plan({ settings: { dayStart: '09:00' },
    lectures: [lecture('late-for-later-wake', weekStart, '21:10', 80)],
    tasks: [task('study-after-wake', 30, { category: 'study' })] });
  assert.ok(assigned(later).every(e => localTime(e.start, zone) >= '09:00'));
  assert.ok(later.conflicts.some(c => c.type === 'routine_sleep_conflict'));
  const earlyWork = plan({ settings: { workDays: [1], workStart: '06:00', workEnd: '09:00', dayStart: '08:00' },
    tasks: [task('early-work', 180)] });
  assert.equal(earlyWork.stats.fixedWorkConflictMinutes, 120);
  assert.equal(earlyWork.stats.scheduledWorkMinutes, 60);
  assert.ok(earlyWork.events.filter(e => e.category === 'work').every(e => localTime(e.start, zone) >= '08:00'));
});

test('viewing another future week never duplicates already allocated undated tasks', () => {
  const input = [task('undated', 120), task('long-deadline', 90, { deadline: at('2026-12-10', '22:00') })];
  const first = plan({ tasks: input });
  assert.equal(assigned(first).reduce((sum, e) => sum + minutes(e), 0), 210);
  const next = planWeek({ weekStart: '2026-11-30', now, tasks: input, existingEvents: first.events });
  assert.equal(assigned(next).length, 0, 'The first week still owns its future allocations');
  const same = plan({ tasks: input, existingEvents: first.events });
  assert.equal(assigned(same).reduce((sum, e) => sum + minutes(e), 0), 210, 'Replanning the same week remains possible');
});
