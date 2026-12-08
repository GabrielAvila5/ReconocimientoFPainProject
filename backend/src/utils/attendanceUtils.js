const { getTzParts, getTzDate } = require('./timeUtils');
const { getShiftForDate, findMatchingHoliday } = require('./shiftUtils');

const TIME_HH_MM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const DATE_YMD_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Parsea "HH:mm" o "HH:mm:ss" a un objeto Date exacto en la zona horaria indicada.
 */
function parseLocalTimeOnDate(dateStr, timeStr, timeZone, addDays = 0) {
  if (!timeStr) return null;
  const dateMatch = DATE_YMD_REGEX.exec(dateStr);
  const timeMatch = TIME_HH_MM_REGEX.exec(timeStr.trim());
  if (!dateMatch || !timeMatch) {
    return { error: `Formato de fecha/hora inválido (${timeStr}). Usa HH:mm.` };
  }

  let year = parseInt(dateMatch[1], 10);
  let month = parseInt(dateMatch[2], 10);
  let day = parseInt(dateMatch[3], 10);

  if (addDays !== 0) {
    const shifted = new Date(Date.UTC(year, month - 1, day + addDays));
    year = shifted.getUTCFullYear();
    month = shifted.getUTCMonth() + 1;
    day = shifted.getUTCDate();
  }

  const hour = parseInt(timeMatch[1], 10);
  const minute = parseInt(timeMatch[2], 10);
  const second = timeMatch[3] ? parseInt(timeMatch[3], 10) : 0;

  return { date: getTzDate(year, month, day, hour, minute, second, timeZone) };
}

/**
 * Construye y valida los timestamps de un registro manual de asistencia.
 * Garantiza que salida >= entrada, recesoFin >= recesoInicio y coherencia con registros existentes.
 */
function buildManualAttendanceTimestamps({
  date,
  entradaTime,
  salidaTime,
  recesoInicioTime,
  recesoFinTime,
  salidaNextDay = false,
  timeZone,
  existingRecord = null
}) {
  if (!date || !DATE_YMD_REGEX.test(date)) {
    return { error: 'La fecha debe tener formato YYYY-MM-DD.' };
  }

  const [, yStr, mStr, dStr] = DATE_YMD_REGEX.exec(date);
  const startOfDay = new Date(Date.UTC(parseInt(yStr, 10), parseInt(mStr, 10) - 1, parseInt(dStr, 10)));

  let entrada = existingRecord?.entrada ? new Date(existingRecord.entrada) : null;
  if (entradaTime) {
    const parsed = parseLocalTimeOnDate(date, entradaTime, timeZone, 0);
    if (parsed.error) return { error: parsed.error };
    entrada = parsed.date;
  }

  if (!entrada) {
    return { error: 'La hora de entrada es obligatoria para registrar asistencia manual.' };
  }

  let salida = existingRecord?.salida ? new Date(existingRecord.salida) : null;
  if (salidaTime) {
    const parsed = parseLocalTimeOnDate(date, salidaTime, timeZone, salidaNextDay ? 1 : 0);
    if (parsed.error) return { error: parsed.error };
    salida = parsed.date;
  }

  if (salida && salida.getTime() < entrada.getTime()) {
    return {
      error: 'La hora de salida no puede ser menor que la hora de entrada. Si corresponde a un turno nocturno, marca la opción de salida al día siguiente.'
    };
  }

  let recesoInicio = existingRecord?.recesoInicio ? new Date(existingRecord.recesoInicio) : null;
  if (recesoInicioTime) {
    const parsed = parseLocalTimeOnDate(date, recesoInicioTime, timeZone, 0);
    if (parsed.error) return { error: parsed.error };
    recesoInicio = parsed.date;
  }

  let recesoFin = existingRecord?.recesoFin ? new Date(existingRecord.recesoFin) : null;
  if (recesoFinTime) {
    const parsed = parseLocalTimeOnDate(date, recesoFinTime, timeZone, 0);
    if (parsed.error) return { error: parsed.error };
    recesoFin = parsed.date;
  }

  if (recesoFin && !recesoInicio) {
    return { error: 'Debes indicar la hora de inicio de descanso antes de registrar el fin de descanso.' };
  }

  if (recesoInicio && recesoInicio.getTime() < entrada.getTime()) {
    return { error: 'El inicio de descanso no puede ser anterior a la hora de entrada.' };
  }

  if (recesoInicio && recesoFin && recesoFin.getTime() < recesoInicio.getTime()) {
    return { error: 'El fin de descanso no puede ser anterior al inicio de descanso.' };
  }

  if (salida && recesoFin && recesoFin.getTime() > salida.getTime()) {
    return { error: 'El fin de descanso no puede ser posterior a la hora de salida.' };
  }

  return {
    startOfDay,
    entrada,
    salida,
    recesoInicio,
    recesoFin
  };
}

/**
 * Resuelve turno y calcula puntualidad/retardo para una hora de entrada dada.
 */
async function evaluateEntryLateness({
  prismaClient,
  employeeId,
  companyId,
  entradaDate,
  startOfDay,
  shiftId = null,
  settings = null,
  tz,
  employeeDepartmentId = null
}) {
  let isLate = false;
  let lateMinutes = null;
  let resolvedShiftId = null;
  let targetShift = null;

  if (shiftId && shiftId !== -1) {
    targetShift = await prismaClient.shift.findUnique({ where: { id: parseInt(shiftId, 10) } });
    resolvedShiftId = targetShift?.id || null;
  } else {
    const empWithShift = await prismaClient.employee.findUnique({
      where: { id: employeeId },
      include: {
        shifts: { include: { shift: true } },
        department: { include: { shifts: { include: { shift: true } } } }
      }
    });
    targetShift = empWithShift?.shifts?.[0]?.shift || empWithShift?.department?.shifts?.[0]?.shift || null;
    resolvedShiftId = targetShift?.id || null;
    if (employeeDepartmentId === null) {
      employeeDepartmentId = empWithShift?.departmentId || null;
    }
  }

  const shiftInfo = getShiftForDate(targetShift, entradaDate, tz, settings);
  const holidays = await prismaClient.companyHoliday.findMany({
    where: { companyId, date: startOfDay }
  });
  const matchingHoliday = findMatchingHoliday(holidays, entradaDate, employeeDepartmentId, tz);

  let isRestDayWork = false;
  let isHolidayWork = false;

  if (matchingHoliday) {
    isHolidayWork = true;
  } else if (!shiftInfo.isWorkDay) {
    isRestDayWork = true;
  } else {
    const entParts = getTzParts(entradaDate, tz);
    const entTotalMins = entParts.totalMinutes;

    const [shiftHour, shiftMinute] = (shiftInfo.startTime || '09:00').split(':').map(Number);
    let expectedTotalMins = shiftHour * 60 + shiftMinute;

    const lateEvent = await prismaClient.eventRequest.findFirst({
      where: { employeeId, date: startOfDay, type: 'LATE_ARRIVAL', status: 'ACTIVE' },
      orderBy: { createdAt: 'desc' }
    });

    if (lateEvent && lateEvent.startTime) {
      const evParts = getTzParts(new Date(lateEvent.startTime), tz);
      expectedTotalMins = evParts.totalMinutes;
    }

    const tolerance = shiftInfo.tolerance !== null ? shiftInfo.tolerance : (settings?.latenessToleranceMin ?? 15);
    const diffMins = entTotalMins - expectedTotalMins;

    if (diffMins > tolerance) {
      isLate = true;
      lateMinutes = diffMins;
    }
  }

  return {
    resolvedShiftId,
    targetShift,
    isLate,
    lateMinutes,
    isRestDayWork,
    isHolidayWork
  };
}

module.exports = {
  parseLocalTimeOnDate,
  buildManualAttendanceTimestamps,
  evaluateEntryLateness
};
