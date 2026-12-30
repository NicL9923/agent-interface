import { useId, useState } from "react";
import { Input } from "../../components/ui/input";
import { NativeSelect } from "../../components/ui/native-select";
import { ROUTINE_LIMITS } from "../../shared/limits";

const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const intervals = { "every 1h": "Every hour", "every 6h": "Every 6 hours" };

// Recognize only schedules the controls can round-trip. The server resolves dates and DST.
export function clockSchedule(schedule: string) {
  const match = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+(\*|1-5|[0-7]|[a-z]{3})$/i.exec(
    schedule.trim(),
  );
  const minuteText = match?.[1];
  const hourText = match?.[2];
  const fieldText = match?.[3];
  if (!minuteText || !hourText || !fieldText || Number(minuteText) > 59 || Number(hourText) > 23)
    return;
  const field = fieldText.toLowerCase();
  const mode = field === "*" ? "Daily" : field === "1-5" ? "Weekdays" : "Weekly";
  const day =
    mode !== "Weekly"
      ? 1
      : /^\d$/.test(field)
        ? Number(field) % 7
        : days.findIndex((name) => name.slice(0, 3).toLowerCase() === field);
  if (day < 0) return;
  const time = `${hourText.padStart(2, "0")}:${minuteText.padStart(2, "0")}`;
  const hour = Number(hourText);
  const frequency = mode === "Weekly" ? `Every ${days[day]}` : mode;
  return {
    mode,
    time,
    day,
    label: `${frequency} at ${hour % 12 || 12}:${time.slice(3)} ${hour < 12 ? "AM" : "PM"}`,
  };
}

export function scheduleLabel(schedule: string) {
  return (
    clockSchedule(schedule)?.label ??
    Object.entries(intervals).find(([value]) => value === schedule)?.[1] ??
    schedule
  );
}

export function RoutineScheduleFields({
  schedule,
  onChange,
}: {
  schedule: string;
  onChange: (schedule: string) => void;
}) {
  const clock = clockSchedule(schedule);
  const id = useId();
  const [mode, setMode] = useState(
    clock?.mode ?? (Object.hasOwn(intervals, schedule) ? schedule : "Custom"),
  );
  const [day, setDay] = useState(clock?.day ?? 1);
  const [time, setTime] = useState(clock?.time ?? "08:00");
  function update(nextMode: string, nextDay: number, nextTime: string) {
    setMode(nextMode);
    setDay(nextDay);
    setTime(nextTime);
    if (nextMode === "Custom") return;
    if (Object.hasOwn(intervals, nextMode)) return onChange(nextMode);
    const [hour, minute] = nextTime.split(":").map(Number);
    const weekday = nextMode === "Weekly" ? nextDay : nextMode === "Weekdays" ? "1-5" : "*";
    onChange(nextTime ? `${minute} ${hour} * * ${weekday}` : "");
  }
  return (
    <>
      <label>
        Schedule
        <NativeSelect value={mode} onChange={(e) => update(e.target.value, day, time)}>
          <option>Weekly</option>
          <option>Daily</option>
          <option>Weekdays</option>
          {Object.entries(intervals).map(([value, label]) => (
            <option value={value} key={value}>
              {label}
            </option>
          ))}
          <option>Custom</option>
        </NativeSelect>
      </label>
      {mode === "Custom" ? (
        <label htmlFor={`${id}-custom`}>
          Custom schedule
          <Input
            id={`${id}-custom`}
            required
            maxLength={ROUTINE_LIMITS.schedule}
            value={schedule}
            onChange={(e) => onChange(e.target.value)}
            className="routine-schedule font-mono"
            placeholder="Cron, interval (every 30m), or ISO time"
          />
        </label>
      ) : (
        !Object.hasOwn(intervals, mode) && (
          <>
            {mode === "Weekly" && (
              <label>
                Day
                <NativeSelect
                  value={day}
                  onChange={(e) => update(mode, Number(e.target.value), time)}
                >
                  {days.map((name, index) => (
                    <option key={name} value={index}>
                      {name}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            )}
            <label htmlFor={`${id}-time`}>
              Time
              <Input
                id={`${id}-time`}
                type="time"
                required
                value={time}
                onChange={(e) => update(mode, day, e.target.value)}
              />
            </label>
            {clock && <strong>{clock.label}</strong>}
          </>
        )
      )}
    </>
  );
}
