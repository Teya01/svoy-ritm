/**
 * Balance scheduling core. All stored instants are UTC; user-facing calendar
 * dates are interpreted in an explicit IANA time zone. No third-party runtime.
 */
const MINUTE = 60_000;
const formatters = new Map();

export const defaultSettings = Object.freeze({
  timezone: 'Asia/Novosibirsk',
  studyTimezone: 'Europe/Moscow',
  studyGroup: null,
  includeOptional: false,
  workDays: [1, 2, 3, 4, 5],
  workStart: '13:00',
  workEnd: '22:00',
  lunchStart: '14:00',
  lunchMinutes: 60,
  dayStart: '07:00',
  taskDayStart: '07:30',
  sleepStart: '23:00',
  replayAfter: '19:40',
  replayInclusive: true,
  replayWindows: [['07:30', '10:50'], ['11:40', '12:40']],
  exerciseStart: '11:00',
  exerciseMinutes: 30,
  showerMinutes: 10,
  breakfastStart: '07:00',
  breakfastMinutes: 30,
  weekdayDinnerStart: '22:00',
  weekendDinnerStart: '19:00',
  dinnerMinutes: 30,
  familyWeekdayStart: '22:30',
  familyWeekdayMinutes: 30,
  familyWeekendStart: '18:00',
  familyWeekendMinutes: 60,
  weekendLunchStart: '14:00',
  saturdayFreeStart: '15:00',
  saturdayFreeMinutes: 180,
  cleaningSaturdayStart: '09:30',
  cleaningSaturdayMinutes: 90,
  groceriesSaturdayStart: '12:00',
  groceriesSaturdayMinutes: 60,
  mealPrepSundayWindows: [['09:00', '11:00'], ['11:40', '13:10']],
  maxSessionMinutes: 50,
  minSessionMinutes: 20,
});

function formatter(timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }));
  }
  return formatters.get(timeZone);
}

function zonedParts(instant, timeZone) {
  const parts = {};
  for (const part of formatter(timeZone).formatToParts(new Date(instant))) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return parts;
}

export function localDate(instant, timeZone = defaultSettings.timezone) {
  const p = zonedParts(instant, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

export function localTime(instant, timeZone = defaultSettings.timezone) {
  const p = zonedParts(instant, timeZone);
  return `${p.hour}:${p.minute}`;
}

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const n = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(n) && new Date(n).toISOString().slice(0, 10) === date;
}

function timeMinutes(time) {
  if (!/^\d{2}:\d{2}$/.test(String(time))) throw new RangeError(`Некорректное время: ${time}`);
  const [h, m] = time.split(':').map(Number);
  if (h > 23 || m > 59) throw new RangeError(`Некорректное время: ${time}`);
  return h * 60 + m;
}

export function addDays(date, amount) {
  if (!validDate(date)) throw new RangeError(`Некорректная дата: ${date}`);
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + amount);
  return d.toISOString().slice(0, 10);
}

export function startOfWeek(date) {
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  return addDays(date, -((weekday + 6) % 7));
}

/** Resolve a local calendar time to an ISO instant, without browser-zone leaks. */
export function zonedDateTime(date, time, timeZone = defaultSettings.timezone) {
  if (!validDate(date)) throw new RangeError(`Некорректная дата: ${date}`);
  timeMinutes(time);
  const [y, m, d] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const target = Date.UTC(y, m - 1, d, hour, minute);
  let candidate = target;
  for (let i = 0; i < 5; i++) {
    const p = zonedParts(candidate, timeZone);
    const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    const next = candidate + target - wall;
    if (next === candidate) break;
    candidate = next;
  }
  if (localDate(candidate, timeZone) !== date || localTime(candidate, timeZone) !== time) {
    throw new RangeError(`Время ${date} ${time} не существует в часовом поясе ${timeZone}`);
  }
  return new Date(candidate).toISOString();
}

export function formatMinutes(minutes) {
  const n = Math.max(0, Math.round(minutes));
  if (n < 60) return `${n} мин`;
  return `${Math.floor(n / 60)} ч${n % 60 ? ` ${n % 60} мин` : ''}`;
}

function instant(value, zone, isDeadline = false) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (value instanceof Date) return value.getTime();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return Date.parse(zonedDateTime(isDeadline ? addDays(value, 1) : value, '00:00', zone)) - (isDeadline ? 1 : 0);
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) {
    return Date.parse(zonedDateTime(value.slice(0, 10), value.slice(11, 16), zone));
  }
  // Instants from external sources must carry their own offset.
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return NaN;
  return Date.parse(value);
}

const ms = (date, time, zone) => Date.parse(zonedDateTime(date, time, zone));
const iso = value => new Date(value).toISOString();
const duration = event => (Date.parse(event.end) - Date.parse(event.start)) / MINUTE;
const overlaps = (a, b) => a[0] < b[1] && b[0] < a[1];
const rangeOf = event => [Date.parse(event.start), Date.parse(event.end)];

function mergeIntervals(intervals) {
  const out = [];
  for (const [start, end] of intervals.filter(x => x[1] > x[0]).sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

function subtractIntervals(windows, occupied) {
  const busy = mergeIntervals(occupied);
  const out = [];
  for (const [start, end] of mergeIntervals(windows)) {
    let cursor = start;
    for (const [b0, b1] of busy) {
      if (b1 <= cursor) continue;
      if (b0 >= end) break;
      if (b0 > cursor) out.push([cursor, Math.min(b0, end)]);
      cursor = Math.max(cursor, b1);
      if (cursor >= end) break;
    }
    if (cursor < end) out.push([cursor, end]);
  }
  return out;
}

const sumMinutes = intervals => intervals.reduce((sum, [a, b]) => sum + (b - a) / MINUTE, 0);
const round = value => Math.round(value * 100) / 100;

function eventRecord(id, title, category, start, end, extra = {}) {
  return { id, title, category, start: iso(start), end: iso(end),
    durationMinutes: round((end - start) / MINUTE), fixed: true, source: 'routine', ...extra };
}

function buildRoutines(days, settings, completed) {
  const events = [];
  const zone = settings.timezone;
  for (const date of days) {
    const day = new Date(`${date}T12:00:00Z`).getUTCDay();
    const workday = settings.workDays.includes(day);
    const put = (key, title, category, time, minutes, meta = {}) => {
      if (!(minutes > 0)) return;
      const start = ms(date, time, zone);
      const id = `routine:${date}:${key}`;
      events.push(eventRecord(id, title, category, start, start + minutes * MINUTE, {
        completed: completed.has(id), meta: { routine: key, weekday: day, date, ...meta },
      }));
    };
    put('breakfast', 'Завтрак на двоих', 'food', settings.breakfastStart, settings.breakfastMinutes, { meal: 'breakfast' });
    put('exercise', day % 2 ? 'Йога · мягкая практика' : 'Танцы · энергия и движение', 'health', settings.exerciseStart, settings.exerciseMinutes);
    if (settings.showerMinutes > 0) {
      const start = ms(date, settings.exerciseStart, zone) + settings.exerciseMinutes * MINUTE;
      const id = `routine:${date}:shower`;
      events.push(eventRecord(id, 'Душ и восстановление', 'health', start, start + settings.showerMinutes * MINUTE,
        { completed: completed.has(id), meta: { routine: 'shower', weekday: day, date } }));
    }
    put('lunch', 'Обед и перерыв', 'food', workday ? settings.lunchStart : settings.weekendLunchStart, settings.lunchMinutes, { meal: 'lunch' });
    put('dinner', 'Ужин на двоих', 'food', workday ? settings.weekdayDinnerStart : settings.weekendDinnerStart, settings.dinnerMinutes, { meal: 'dinner' });
    put('family', 'Время с семьёй', 'family', workday ? settings.familyWeekdayStart : settings.familyWeekendStart,
      workday ? settings.familyWeekdayMinutes : settings.familyWeekendMinutes);
    if (day === 6) {
      put('laundry-start', 'Стирка · загрузить и запустить', 'home', '09:00', 30,
        { note: 'Время работы машины не занимает ваш календарь.' });
      put('cleaning', 'Полная уборка дома', 'home', settings.cleaningSaturdayStart, settings.cleaningSaturdayMinutes);
      put('laundry-finish', 'Развесить бельё', 'home', '11:45', 15);
      put('groceries', 'Покупки на неделю · на двоих', 'home', settings.groceriesSaturdayStart, settings.groceriesSaturdayMinutes);
      put('free-time', 'Свободное время · без задач', 'rest', settings.saturdayFreeStart, settings.saturdayFreeMinutes);
    }
    if (day === 0) {
      settings.mealPrepSundayWindows.forEach(([start, end], index) => {
        const minutes = (ms(date, end, zone) - ms(date, start, zone)) / MINUTE;
        put(`meal-prep-${index + 1}`, index ? 'Заготовки · фасовка, заморозка и уборка' : 'Готовим на неделю · на двоих', 'food', start, minutes,
          { note: 'Готовые порции на конец недели заморозить; размораживать в холодильнике.' });
      });
    }
  }
  return events;
}

function normaliseSettings(input) {
  const settings = { ...defaultSettings, ...input };
  settings.workDays = [...new Set((input?.workDays ?? defaultSettings.workDays).map(Number))].filter(n => Number.isInteger(n) && n >= 0 && n <= 6);
  formatter(settings.timezone);
  formatter(settings.studyTimezone);
  for (const key of ['workStart', 'workEnd', 'lunchStart', 'dayStart', 'taskDayStart', 'sleepStart', 'replayAfter',
    'exerciseStart', 'breakfastStart', 'weekdayDinnerStart', 'weekendDinnerStart', 'familyWeekdayStart',
    'familyWeekendStart', 'weekendLunchStart', 'saturdayFreeStart', 'cleaningSaturdayStart', 'groceriesSaturdayStart']) {
    timeMinutes(settings[key]);
  }
  if (timeMinutes(settings.workEnd) <= timeMinutes(settings.workStart)) throw new RangeError('Конец работы должен быть позже начала в тот же день.');
  if (timeMinutes(settings.sleepStart) <= timeMinutes(settings.dayStart)) throw new RangeError('Время сна должно быть позже начала дня.');
  for (const key of ['lunchMinutes', 'exerciseMinutes', 'showerMinutes', 'breakfastMinutes', 'dinnerMinutes',
    'familyWeekdayMinutes', 'familyWeekendMinutes', 'saturdayFreeMinutes', 'cleaningSaturdayMinutes', 'groceriesSaturdayMinutes']) {
    settings[key] = Number(settings[key]);
    if (!Number.isFinite(settings[key]) || settings[key] < 0 || settings[key] > 1440) throw new RangeError(`Некорректная длительность: ${key}`);
  }
  for (const key of ['replayWindows', 'mealPrepSundayWindows']) {
    if (!Array.isArray(settings[key])) throw new RangeError(`Некорректные интервалы: ${key}`);
    for (const [start, end] of settings[key]) {
      if (timeMinutes(end) <= timeMinutes(start)) throw new RangeError(`Конец интервала ${key} должен быть позже начала.`);
    }
  }
  settings.maxSessionMinutes = Math.max(1, Number(settings.maxSessionMinutes) || 50);
  settings.minSessionMinutes = Math.max(1, Number(settings.minSessionMinutes) || 20);
  return settings;
}

/**
 * Plan a seven-day local calendar. Work is a reserved resource, not spare time
 * for study. Infeasible tasks stay in `unscheduled`, never outside deadlines.
 */
export function planWeek({ weekStart, settings: suppliedSettings = {}, tasks = [], lectures = [],
  existingEvents = [], completedIds = [], now = new Date().toISOString() } = {}) {
  if (!validDate(weekStart)) throw new RangeError('weekStart должен быть датой YYYY-MM-DD.');
  const settings = normaliseSettings(suppliedSettings);
  const zone = settings.timezone;
  const days = Array.from({ length: 7 }, (_, index) => addDays(weekStart, index));
  const start = ms(weekStart, '00:00', zone);
  const end = ms(addDays(weekStart, 7), '00:00', zone);
  const nowMs = instant(now, zone);
  if (!Number.isFinite(nowMs)) throw new RangeError('now должен содержать корректное время и часовой пояс.');
  const notBefore = Math.max(start, Math.ceil(nowMs / MINUTE) * MINUTE);
  const completed = new Set(completedIds);
  const taskMap = new Map(tasks.filter(Boolean).map(task => [String(task.id), task]));
  const conflicts = [];
  const unscheduled = [];
  const events = buildRoutines(days, settings, completed);
  const conflictKeys = new Set();
  const addConflict = conflict => {
    const key = conflict.id ?? `${conflict.type}:${(conflict.eventIds ?? []).join(':')}`;
    if (!conflictKeys.has(key)) {
      conflictKeys.add(key);
      conflicts.push({ severity: 'warning', ...conflict, id: key });
    }
  };

  const workWindowsByDay = new Map();
  for (const date of days) {
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    if (!settings.workDays.includes(weekday)) continue;
    const lunchStart = ms(date, settings.lunchStart, zone);
    const windows = subtractIntervals([[ms(date, settings.workStart, zone), ms(date, settings.workEnd, zone)]],
      [[lunchStart, lunchStart + settings.lunchMinutes * MINUTE]]);
    workWindowsByDay.set(date, windows);
  }
  const workWindows = [...workWindowsByDay.values()].flat();
  const awakeWindows = days.map(date => [Math.max(ms(date, settings.taskDayStart, zone), ms(date, settings.dayStart, zone)),
    ms(date, settings.sleepStart, zone)]).filter(([a, b]) => b > a);
  const sleepWindows = days.flatMap(date => [[ms(date, '00:00', zone), ms(date, settings.dayStart, zone)],
    [ms(date, settings.sleepStart, zone), ms(addDays(date, 1), '00:00', zone)]]);
  const capacityWorkMinutes = sumMinutes(workWindows);

  // Keep elapsed, in-progress, completed and explicitly pinned task allocations.
  // Merely appearing in the past is not treated as actual completion.
  const preserved = [];
  const consumed = new Map();
  const seenExisting = new Set();
  for (const old of existingEvents) {
    if (!old || seenExisting.has(old.id)) continue;
    seenExisting.add(old.id);
    const [a, b] = rangeOf(old);
    if (!(Number.isFinite(a) && Number.isFinite(b) && b > a)) continue;
    const task = old.taskId == null ? null : taskMap.get(String(old.taskId));
    const done = completed.has(old.id) || old.completed === true || task?.status === 'done';
    const generatedFixed = ['routine', 'lecture', 'work-capacity'].includes(old.source);
    // Removed source rows require review. Keep genuine history, but do not
    // retain a future reservation merely because an old source row was pinned.
    if ((old.sourceMissing || task?.sourceMissing) && a >= nowMs && !done) continue;
    const shouldPreserve = !generatedFixed && (a < nowMs || done || old.pinned === true || old.fixed === true);
    if (!generatedFixed && old.taskId != null && !shouldPreserve && !overlaps([a, b], [start, end])) {
      // Viewing another week must not duplicate a still-future allocation that
      // remains in the caller's stored calendar outside this recalculation.
      consumed.set(String(old.taskId), (consumed.get(String(old.taskId)) || 0) + (b - a) / MINUTE);
      continue;
    }
    if (!shouldPreserve) continue;
    if (old.taskId != null) consumed.set(String(old.taskId), (consumed.get(String(old.taskId)) || 0) + (b - a) / MINUTE);
    if (!overlaps([a, b], [start, end])) continue;
    const event = { ...old, completed: done, preserved: true, durationMinutes: round((b - a) / MINUTE),
      missed: b <= nowMs && !done };
    preserved.push(event);
    events.push(event);
  }

  const replayTasks = [];
  let nextWeekReplayCount = 0;
  let groupRequired = false;
  const seenLectures = new Set();
  for (const lecture of lectures) {
    if (!lecture) continue;
    const id = String(lecture.id ?? `${lecture.title}:${lecture.start}`);
    if (seenLectures.has(id)) continue;
    seenLectures.add(id);
    const sourceZone = lecture.sourceTimezone || settings.studyTimezone;
    let a, b, sourceDate, sourceTime;
    try {
      a = instant(lecture.start, sourceZone);
      b = instant(lecture.end, sourceZone);
      if (!(Number.isFinite(a) && Number.isFinite(b) && b > a)) throw new Error('invalid interval');
      sourceDate = localDate(a, sourceZone);
      sourceTime = timeMinutes(localTime(a, sourceZone));
    } catch {
      addConflict({ id: `invalid-lecture:${id}`, type: 'invalid_source', title: 'Проверьте время занятия',
        message: `Не удалось прочитать время: ${lecture.title || id}. Занятие не размещено.`, eventIds: [id] });
      continue;
    }
    const isLecture = !lecture.type || lecture.type === 'lecture';
    const category = lecture.category === 'growth' ? 'growth' : 'study';
    const cutoff = timeMinutes(settings.replayAfter);
    const defer = isLecture && (settings.replayInclusive ? sourceTime >= cutoff : sourceTime > cutoff);
    const replayDate = addDays(sourceDate, 1);
    const inRange = defer ? days.includes(replayDate) : overlaps([a, b], [start, end]);
    if (lecture.sourceMissing) {
      if (inRange) addConflict({ id: `source-missing-lecture:${id}`, type: 'source_missing',
        title: 'Занятие исчезло из источника',
        message: `«${lecture.title}» больше нет в обновлённом расписании. Оно не размещено; проверьте перенос или отмену.`, eventIds: [], sourceId: id });
      continue;
    }
    if (lecture.optional && !settings.includeOptional) continue;
    const groups = Array.isArray(lecture.group) ? lecture.group.map(String) : lecture.group == null || lecture.group === '' ? [] : [String(lecture.group)];
    if (groups.length) {
      if (settings.studyGroup == null || settings.studyGroup === '') {
        if (inRange) groupRequired = true;
        continue;
      }
      if (!groups.includes(String(settings.studyGroup))) continue;
    }
    if (defer && replayDate === addDays(weekStart, 7)) nextWeekReplayCount++;
    if (!inRange) continue;
    if (defer) {
      const windows = settings.replayWindows.map(([s, e]) => [ms(replayDate, s, zone), ms(replayDate, e, zone)]);
      if (!windows.length) {
        unscheduled.push({ taskId: `replay:${id}`, title: `Пересмотр: ${lecture.title}`, category,
          remainingMinutes: Math.ceil((b - a) / MINUTE), reason: 'no_replay_window',
          message: 'В настройках нет утреннего окна для пересмотра.' });
        continue;
      }
      replayTasks.push({ id: `replay:${id}`, title: `Пересмотр: ${lecture.title}`, category,
        minutes: Math.ceil((b - a) / MINUTE), priority: 'high', earliest: iso(windows[0][0]),
        deadline: iso(windows.at(-1)[1]), windows, replay: true, replayDate,
        url: lecture.recordingUrl || lecture.url || '', notes: lecture.notes || '',
        meta: { originalStart: iso(a), originalEnd: iso(b), sourceTimezone: sourceZone, sourceLectureId: id,
          recordingConfirmed: Boolean(lecture.recordingUrl), sourceUrl: lecture.url || '', replayDate },
      });
      if (!lecture.recordingUrl) {
        addConflict({ id: `recording:${id}`, type: 'recording_missing', severity: 'info',
          title: 'Нужна ссылка на запись', message: `Для «${lecture.title}» зарезервировано утро ${replayDate}. Доступность записи ещё не подтверждена.`,
          eventIds: [], taskId: `replay:${id}`, date: replayDate });
      }
    } else {
      const eventId = `lecture:${id}`;
      const event = eventRecord(eventId, lecture.title || 'Занятие', category, a, b, {
        source: 'lecture', url: lecture.url || '', completed: completed.has(eventId),
        meta: { lectureId: id, type: lecture.type || 'lecture', sourceTimezone: sourceZone,
          sourceStart: lecture.start, sourceEnd: lecture.end, group: lecture.group ?? null },
      });
      events.push(event);
      if (sleepWindows.some(window => overlaps([a, b], window))) {
        addConflict({ id: `night:${id}`, type: 'sleep_conflict', title: 'Занятие пересекается со временем сна',
          message: `«${event.title}» проходит за пределами ${settings.dayStart}–${settings.sleepStart} (${zone}). Для семинаров и экзаменов автоматического переноса нет.`,
          eventIds: [eventId], date: localDate(a, zone) });
      }
    }
  }
  if (groupRequired) {
    addConflict({ id: 'study-group-required', type: 'group_required', title: 'Выберите учебную группу',
      message: 'В расписании есть разные группы. Групповые занятия и задания не размещены, пока вы не выберете свою группу в настройках.', eventIds: [] });
  }

  // Fixed overlaps are surfaced explicitly. A real seminar/exam is never moved
  // to make the plan look feasible; flexible allocations avoid both appointments.
  const hardEvents = [...events];
  const hardRanges = hardEvents.map(rangeOf);
  for (const event of hardEvents.filter(e => e.source !== 'lecture')) {
    if (!sleepWindows.some(window => overlaps(rangeOf(event), window))) continue;
    addConflict({ id: `routine-sleep:${event.id}`, type: 'routine_sleep_conflict',
      title: 'Фиксированное событие пересекается со сном',
      message: `«${event.title}» выходит за выбранное время бодрствования ${settings.dayStart}–${settings.sleepStart}. Проверьте время события или настройки сна.`,
      eventIds: [event.id], date: localDate(event.start, zone) });
  }
  for (let i = 0; i < hardEvents.length; i++) {
    for (let j = i + 1; j < hardEvents.length; j++) {
      if (!overlaps(hardRanges[i], hardRanges[j])) continue;
      const [one, two] = [hardEvents[i], hardEvents[j]];
      // Future routines are rebuilt; duplicate user-pinned copies are reported too.
      addConflict({ id: `fixed:${[one.id, two.id].sort().join('|')}`, type: 'fixed_overlap',
        title: 'Два события в одно время', message: `«${one.title}» и «${two.title}» пересекаются. Нужно выбрать, что перенести.`,
        eventIds: [one.id, two.id], minutes: round((Math.min(hardRanges[i][1], hardRanges[j][1]) - Math.max(hardRanges[i][0], hardRanges[j][0])) / MINUTE),
        date: localDate(Math.max(hardRanges[i][0], hardRanges[j][0]), zone) });
    }
  }
  let fixedWorkConflictMinutes = 0;
  const nonworkHardRanges = [...hardEvents.filter(event => event.category !== 'work').map(rangeOf), ...sleepWindows];
  for (const [date, windows] of workWindowsByDay) {
    const available = subtractIntervals(windows, nonworkHardRanges);
    const lost = sumMinutes(windows) - sumMinutes(available);
    if (lost > 0) {
      fixedWorkConflictMinutes += lost;
      const blocking = hardEvents.filter(event => event.category !== 'work' && windows.some(w => overlaps(w, rangeOf(event))));
      addConflict({ id: `work:${date}`, type: 'work_conflict', title: 'Не помещаются все рабочие часы',
        message: `${date}: ${formatMinutes(lost)} рабочего времени пересекаются с фиксированными событиями или сном. Проверьте рабочие часы; для занятий нужен согласованный перенос.`,
        eventIds: blocking.map(event => event.id), minutes: round(lost), date });
    }
  }

  // Explicitly pinned work is respected, but never silently accepted outside
  // work hours or past its task deadline.
  for (const event of preserved) {
    const range = rangeOf(event);
    if (event.category === 'work' && sumMinutes(subtractIntervals([range], workWindows)) > 0) {
      addConflict({ id: `work-hours:${event.id}`, type: 'outside_work_hours', title: 'Закреплённая работа вне рабочих часов',
        message: `«${event.title}» закреплена вне разрешённых рабочих интервалов.`, eventIds: [event.id] });
    }
    const task = taskMap.get(String(event.taskId));
    if (task?.deadline) {
      const due = instant(task.deadline, zone, true);
      if (Number.isFinite(due) && range[1] > due) addConflict({ id: `pinned-deadline:${event.id}`, type: 'deadline_conflict',
        title: 'Закреплённый блок позже дедлайна', message: `«${event.title}» заканчивается после дедлайна задачи.`, eventIds: [event.id] });
    }
  }

  const futureWorkWindows = workWindows.map(([a, b]) => [Math.max(a, notBefore), b]).filter(([a, b]) => b > a);
  const availableWorkMinutes = sumMinutes(subtractIntervals(futureWorkWindows, [...hardRanges, ...sleepWindows]));
  const priorityRank = { high: 0, medium: 1, low: 2 };
  const seenTasks = new Set();
  const pool = [];
  for (const raw of [...replayTasks, ...tasks]) {
    if (!raw || raw.id == null || seenTasks.has(String(raw.id))) continue;
    seenTasks.add(String(raw.id));
    if (raw.status === 'done') continue;
    const task = { ...raw, id: String(raw.id) };
    const minutes = Number(task.minutes);
    if (task.sourceMissing) {
      const remaining = Math.max(0, (Number.isFinite(minutes) ? minutes : 0) - (consumed.get(task.id) || 0));
      if (remaining > 0) unscheduled.push({ taskId: task.id, title: task.title || 'Задача', category: task.category || 'study',
        remainingMinutes: remaining, reason: 'source_missing', deadline: task.deadline || null,
        message: 'Задание исчезло из обновлённой таблицы. Проверьте отмену или новый срок; автоматическое размещение приостановлено.' });
      addConflict({ id: `source-missing-task:${task.id}`, type: 'source_missing', title: 'Нужно проверить задание',
        message: `«${task.title || 'Задача'}» больше нет в источнике; оставлена для проверки, без новых блоков в календаре.`, taskId: task.id, eventIds: [] });
      continue;
    }
    const taskGroups = Array.isArray(task.group) ? task.group.map(String) : task.group == null || task.group === '' ? [] : [String(task.group)];
    if (taskGroups.length) {
      if (settings.studyGroup == null || settings.studyGroup === '') {
        addConflict({ id: 'study-group-required', type: 'group_required', title: 'Выберите учебную группу',
          message: 'В расписании есть разные группы. Групповые занятия и задания не размещены, пока вы не выберете свою группу в настройках.', eventIds: [] });
        continue;
      }
      if (!taskGroups.includes(String(settings.studyGroup))) continue;
    }
    if (task.optional && !settings.includeOptional) continue;
    let earliest, deadline;
    try {
      earliest = instant(task.earliest, zone) ?? start;
      deadline = instant(task.deadline, zone, true) ?? end;
    } catch { earliest = NaN; deadline = NaN; }
    if (!(Number.isFinite(minutes) && minutes > 0 && Number.isFinite(earliest) && Number.isFinite(deadline))) {
      unscheduled.push({ taskId: task.id, title: task.title || 'Задача', category: task.category || 'growth',
        remainingMinutes: Number.isFinite(minutes) && minutes > 0 ? minutes : 0, reason: 'invalid_task',
        message: 'Укажите положительную длительность и корректные даты с часовым поясом.' });
      continue;
    }
    const remaining = Math.max(0, minutes - (consumed.get(task.id) || 0));
    if (remaining <= 0) continue;
    pool.push({ ...task, minutes, remaining, earliestMs: Math.max(earliest, notBefore),
      deadlineMs: Math.min(deadline, end), actualDeadlineMs: deadline });
  }
  pool.sort((a, b) => Number(Boolean(b.replay)) - Number(Boolean(a.replay)) ||
    a.actualDeadlineMs - b.actualDeadlineMs || (priorityRank[a.priority] ?? 1) - (priorityRank[b.priority] ?? 1) ||
    a.id.localeCompare(b.id));

  for (const task of pool) {
    let remaining = task.remaining;
    let windows = task.replay ? task.windows : task.category === 'work' ? workWindows : awakeWindows;
    windows = windows.map(([a, b]) => [Math.max(a, task.earliestMs), Math.min(b, task.deadlineMs)]).filter(([a, b]) => b > a);
    const occupied = [...events.map(rangeOf), ...sleepWindows];
    if (task.category !== 'work') occupied.push(...workWindows);
    const slots = subtractIntervals(windows, occupied);
    const chunkMax = Math.max(1, Math.min(1440, Number(task.chunkMinutes) || settings.maxSessionMinutes));
    const minChunk = Math.max(1, Math.min(chunkMax, Number(task.minChunkMinutes) || settings.minSessionMinutes));
    for (const [slotStart, slotEnd] of slots) {
      let cursor = slotStart;
      while (remaining > 0 && cursor < slotEnd) {
        const room = Math.floor((slotEnd - cursor) / MINUTE);
        if (room < Math.min(minChunk, remaining)) break;
        let chunk = Math.min(room, chunkMax, remaining);
        if (remaining > chunk && remaining - chunk < minChunk && remaining - minChunk >= minChunk && remaining - minChunk <= room) {
          chunk = Math.min(chunk, remaining - minChunk);
        }
        // Leave a usable tail in this particular free interval. A 60-minute
        // window is 40 + 20, not 50 + an unusable 10-minute fragment.
        const slotTail = room - chunk;
        if (remaining > chunk && slotTail > 0 && slotTail < minChunk && room - minChunk >= minChunk) {
          chunk = Math.min(chunk, room - minChunk);
        }
        if (chunk <= 0) break;
        const id = `task:${task.id}:${cursor}`;
        events.push(eventRecord(id, task.title || 'Задача', task.category || 'growth', cursor, cursor + chunk * MINUTE, {
          fixed: false, source: task.replay ? 'replay' : 'task', taskId: task.id, completed: completed.has(id),
          url: task.url || '', notes: task.notes || '', priority: task.priority || 'medium',
          deadline: task.deadline || null, meta: { ...(task.meta || {}), allocatedMinutes: chunk, totalTaskMinutes: task.minutes },
        }));
        cursor += chunk * MINUTE;
        remaining = Math.max(0, remaining - chunk);
      }
      if (remaining <= 0) break;
    }
    if (remaining > 0) {
      const reason = task.actualDeadlineMs <= nowMs ? 'deadline_passed' : task.replay ? 'replay_morning_full' :
        task.earliestMs >= end ? 'outside_week' : task.category === 'work' ? 'work_capacity' : 'no_free_time';
      const messages = {
        deadline_passed: 'Дедлайн уже прошёл. Уточните новый срок; прошлое время не заполняется.',
        replay_morning_full: 'Утро следующего дня занято. Пересмотр не перенесён на другой день без вашего решения.',
        outside_week: 'Начало задачи находится за пределами выбранной недели.',
        work_capacity: 'Не хватает рабочих часов до дедлайна. Личное время не используется для работы автоматически.',
        no_free_time: 'Не хватает свободного времени до дедлайна. Сон, работа и фиксированные занятия защищены.',
      };
      unscheduled.push({ taskId: task.id, title: task.title || 'Задача', category: task.category || 'growth',
        remainingMinutes: round(remaining), allocatedMinutes: round(task.remaining - remaining), reason,
        message: messages[reason], deadline: task.deadline || null, replayDate: task.replayDate || null });
    }
  }

  // Empty work capacity remains visible, so a light task list never masquerades
  // as a short workday. These blocks are not counted as completed work tasks.
  const freeWork = subtractIntervals(workWindows, [...events.map(rangeOf), ...sleepWindows]);
  for (const [a, b] of freeWork) {
    events.push(eventRecord(`work-capacity:${a}`, 'Работа · свободный блок', 'work', a, b, {
      source: 'work-capacity', completed: false, meta: { capacity: true, date: localDate(a, zone) },
    }));
  }
  events.sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || Date.parse(a.end) - Date.parse(b.end) || a.id.localeCompare(b.id));
  const assigned = events.filter(event => event.taskId != null);
  const workAssigned = assigned.filter(event => event.category === 'work');
  const scheduledWorkMinutes = workAssigned.reduce((sum, event) => sum + duration(event), 0);
  const futureUnassigned = freeWork.map(([a, b]) => [Math.max(a, notBefore), b]).filter(([a, b]) => b > a);
  const workByDay = [...workWindowsByDay].map(([date, windows]) => ({
    date, capacityMinutes: round(sumMinutes(windows)),
    conflictMinutes: round(sumMinutes(windows) - sumMinutes(subtractIntervals(windows, nonworkHardRanges))),
    assignedMinutes: round(workAssigned.reduce((sum, event) => {
      const [a, b] = rangeOf(event);
      return sum + windows.reduce((m, [s, e]) => m + Math.max(0, Math.min(e, b) - Math.max(s, a)) / MINUTE, 0);
    }, 0)),
  }));
  return {
    events, unscheduled, conflicts,
    stats: {
      capacityWorkMinutes: round(capacityWorkMinutes), workCapacityMinutes: round(capacityWorkMinutes),
      scheduledWorkMinutes: round(scheduledWorkMinutes), availableWorkMinutes: round(availableWorkMinutes),
      remainingWorkMinutes: round(Math.max(0, capacityWorkMinutes - scheduledWorkMinutes - fixedWorkConflictMinutes)),
      unassignedWorkMinutes: round(sumMinutes(freeWork)), futureUnassignedWorkMinutes: round(sumMinutes(futureUnassigned)),
      fixedWorkConflictMinutes: round(fixedWorkConflictMinutes),
      scheduledTaskMinutes: round(assigned.reduce((sum, event) => sum + duration(event), 0)),
      completedTaskMinutes: round(assigned.filter(event => event.completed).reduce((sum, event) => sum + duration(event), 0)),
      unscheduledMinutes: round(unscheduled.reduce((sum, task) => sum + task.remainingMinutes, 0)),
      unscheduledCount: unscheduled.length, conflictCount: conflicts.filter(c => c.severity !== 'info').length,
      preservedEventCount: preserved.length, nextWeekReplayCount, workByDay,
      plannedAt: iso(nowMs), timezone: zone, weekStart, weekEnd: addDays(weekStart, 6),
    },
  };
}
