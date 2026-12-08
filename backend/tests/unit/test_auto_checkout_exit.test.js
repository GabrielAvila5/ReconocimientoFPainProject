require('dotenv').config();
const { resolveAutoCheckoutExit } = require('../../src/jobs/attendanceCron');

console.log('================================================================');
console.log('>>> UNIT TEST: resolveAutoCheckoutExit (salida >= entrada)');
console.log('================================================================\n');

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    console.log(`  [PASS] ${message}`);
    passed++;
  } else {
    console.error(`  [FAIL] ${message}`);
    failed++;
  }
}

const tz = 'America/Mexico_City';
const settings = { workdayStartHour: 8, workdayStartMinute: 0, workdayEndHour: 17, workdayEndMinute: 0 };

// Caso 1: Entrada normal 08:00, turno termina 17:00, ahora es 22:00 mismo día -> cierra a las 17:00
{
  const recordDate = new Date('2026-12-07T00:00:00.000Z');
  const entrada = new Date('2026-12-07T14:00:00.000Z'); // 08:00 CDMX (UTC-6)
  const now = new Date('2026-12-08T04:00:00.000Z'); // 22:00 CDMX
  const currentStartOfDay = new Date('2026-12-07T00:00:00.000Z');

  const res = resolveAutoCheckoutExit({
    record: { date: recordDate, entrada },
    activeShift: null,
    settings,
    tz,
    now,
    currentStartOfDay
  });

  assert(res.shouldClose === true, 'Caso 1: Debe cerrar después de 4h de expirado el turno');
  assert(res.salida.getTime() === new Date('2026-12-07T23:00:00.000Z').getTime(), 'Caso 1: Salida esperada a las 17:00 CDMX (23:00 UTC)');
  assert(res.salida.getTime() >= entrada.getTime(), 'Caso 1: Salida >= entrada');
}

// Caso 2: Entrada tardía / de pruebas a las 21:10 CDMX (turno terminó 17:00 CDMX), ahora es 21:15 CDMX
// Antes: cerraba a las 21:15 poniendo salida=17:00 (< entrada 21:10)!
{
  const recordDate = new Date('2026-12-07T00:00:00.000Z');
  const entrada = new Date('2026-12-08T03:10:00.000Z'); // 21:10 CDMX del 7 dic
  const nowSameNight = new Date('2026-12-08T03:15:00.000Z'); // 21:15 CDMX del 7 dic
  const currentStartOfDaySame = new Date('2026-12-07T00:00:00.000Z');

  const resSameNight = resolveAutoCheckoutExit({
    record: { date: recordDate, entrada },
    activeShift: null,
    settings,
    tz,
    now: nowSameNight,
    currentStartOfDay: currentStartOfDaySame
  });

  assert(resSameNight.shouldClose === false, 'Caso 2a: No debe autocerrar 5 minutos después de entrar a las 21:10');
  assert(resSameNight.salida.getTime() >= entrada.getTime(), 'Caso 2a: Salida calculada nunca es menor que entrada');

  // Al día siguiente, cuando sí debe cerrar por cambio de día
  const nextDayNow = new Date('2026-12-08T15:00:00.000Z');
  const nextStartOfDay = new Date('2026-12-08T00:00:00.000Z');

  const resNextDay = resolveAutoCheckoutExit({
    record: { date: recordDate, entrada },
    activeShift: null,
    settings,
    tz,
    now: nextDayNow,
    currentStartOfDay: nextStartOfDay
  });

  assert(resNextDay.shouldClose === true, 'Caso 2b: Al día siguiente sí debe autocerrar');
  assert(resNextDay.salida.getTime() === entrada.getTime(), 'Caso 2b: Si entrada > fin de turno, salida se ajusta a entrada (nunca menor)');
  assert(resNextDay.earlyExitReason.includes('entrada posterior al fin de turno'), 'Caso 2b: Registra motivo claro');
}

// Caso 3: Horas extra con minutes (sin endTime explícito)
{
  const recordDate = new Date('2026-12-07T00:00:00.000Z');
  const entrada = new Date('2026-12-07T14:00:00.000Z'); // 08:00 CDMX
  const now = new Date('2026-12-08T06:00:00.000Z'); // 00:00 CDMX del 8 dic
  const currentStartOfDay = new Date('2026-12-07T00:00:00.000Z');

  const res = resolveAutoCheckoutExit({
    record: { date: recordDate, entrada },
    activeShift: null,
    settings,
    tz,
    overtimeEvent: { minutes: 120 }, // +2h => 19:00 CDMX (01:00 UTC del 8 dic)
    now,
    currentStartOfDay
  });

  assert(res.shouldClose === true, 'Caso 3: Cierra tras fin de turno + horas extra + buffer');
  assert(res.salida.getTime() === new Date('2026-12-08T01:00:00.000Z').getTime(), 'Caso 3: Incluye los minutos de horas extra (19:00 CDMX)');
}

console.log(`\nResultados: ${passed} pasados, ${failed} fallados.`);
if (failed > 0) process.exit(1);
