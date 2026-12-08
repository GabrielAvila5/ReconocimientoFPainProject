require('dotenv').config();
const { buildManualAttendanceTimestamps } = require('../../src/utils/attendanceUtils');

console.log('================================================================');
console.log('>>> UNIT TEST: buildManualAttendanceTimestamps');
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

// 1. Registro manual completo válido
{
  const res = buildManualAttendanceTimestamps({
    date: '2026-12-08',
    entradaTime: '08:15',
    salidaTime: '17:30',
    recesoInicioTime: '13:00',
    recesoFinTime: '14:00',
    timeZone: tz
  });

  assert(!res.error, 'Caso 1: Registro completo válido no devuelve error');
  assert(res.startOfDay.toISOString() === '2026-12-08T00:00:00.000Z', 'Caso 1: startOfDay en medianoche UTC');
  assert(res.salida.getTime() > res.entrada.getTime(), 'Caso 1: salida > entrada');
  assert(res.recesoFin.getTime() > res.recesoInicio.getTime(), 'Caso 1: recesoFin > recesoInicio');
}

// 2. Falta entrada cuando no existe registro previo
{
  const res = buildManualAttendanceTimestamps({
    date: '2026-12-08',
    salidaTime: '17:00',
    timeZone: tz,
    existingRecord: null
  });
  assert(Boolean(res.error), 'Caso 2: Rechaza registro sin hora de entrada cuando no existe previo');
}

// 3. Completar salida sobre un registro previo que ya tiene entrada
{
  const existing = {
    entrada: new Date('2026-12-08T14:00:00.000Z'), // 08:00 CDMX
    salida: null
  };
  const res = buildManualAttendanceTimestamps({
    date: '2026-12-08',
    salidaTime: '17:00',
    timeZone: tz,
    existingRecord: existing
  });
  assert(!res.error, 'Caso 3: Permite completar salida cuando ya existe entrada previa');
  assert(res.entrada.getTime() === existing.entrada.getTime(), 'Caso 3: Conserva entrada previa');
  assert(res.salida.getTime() > res.entrada.getTime(), 'Caso 3: Salida posterior a entrada previa');
}

// 4. Rechazar salida < entrada en turno diurno
{
  const res = buildManualAttendanceTimestamps({
    date: '2026-12-08',
    entradaTime: '18:00',
    salidaTime: '17:00',
    salidaNextDay: false,
    timeZone: tz
  });
  assert(Boolean(res.error), 'Caso 4: Rechaza salida menor que entrada en turno diurno');
}

// 5. Permitir salida < entrada de reloj cuando salidaNextDay = true (turno nocturno)
{
  const res = buildManualAttendanceTimestamps({
    date: '2026-12-08',
    entradaTime: '22:00',
    salidaTime: '06:00',
    salidaNextDay: true,
    timeZone: tz
  });
  assert(!res.error, 'Caso 5: Permite turno nocturno con salidaNextDay = true');
  assert(res.salida.getTime() > res.entrada.getTime(), 'Caso 5: Timestamp de salida es del día siguiente (> entrada)');
}

// 6. Validaciones de descansos
{
  const resFinSinInicio = buildManualAttendanceTimestamps({
    date: '2026-12-08',
    entradaTime: '08:00',
    recesoFinTime: '14:00',
    timeZone: tz
  });
  assert(Boolean(resFinSinInicio.error), 'Caso 6a: Rechaza fin de descanso sin inicio');

  const resRecesoInvertido = buildManualAttendanceTimestamps({
    date: '2026-12-08',
    entradaTime: '08:00',
    recesoInicioTime: '14:00',
    recesoFinTime: '13:00',
    timeZone: tz
  });
  assert(Boolean(resRecesoInvertido.error), 'Caso 6b: Rechaza fin de descanso menor que inicio');

  const resRecesoAntesEntrada = buildManualAttendanceTimestamps({
    date: '2026-12-08',
    entradaTime: '09:00',
    recesoInicioTime: '08:30',
    timeZone: tz
  });
  assert(Boolean(resRecesoAntesEntrada.error), 'Caso 6c: Rechaza inicio de descanso anterior a entrada');

  const resRecesoDespuesSalida = buildManualAttendanceTimestamps({
    date: '2026-12-08',
    entradaTime: '08:00',
    salidaTime: '15:00',
    recesoInicioTime: '13:00',
    recesoFinTime: '15:30',
    timeZone: tz
  });
  assert(Boolean(resRecesoDespuesSalida.error), 'Caso 6d: Rechaza fin de descanso posterior a salida');
}

console.log(`\nResultados: ${passed} pasados, ${failed} fallados.`);
if (failed > 0) process.exit(1);
