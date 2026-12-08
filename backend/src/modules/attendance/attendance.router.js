const express = require('express');
const router = express.Router();
const requireApiKey = require('../../middlewares/requireApiKey');
const requireJwt = require('../../middlewares/requireJwt');
const { requireAuth, requireRole } = require('../auth/auth.middleware');
const { getTenantContext } = require('../../middlewares/tenantContext');
const prisma = require('../../utils/prisma');
const { euclideanDistance, syncFaceCache } = require('../../utils/faceMath');
const { getStartOfDay, getTzParts, DEFAULT_TZ } = require('../../utils/timeUtils');
const { getShiftForDate, findMatchingHoliday } = require('../../utils/shiftUtils');
const { getCompanyAttendanceRangeStatus, evaluateEmployeeDayStatus, persistDayStatusSnapshot } = require('../../utils/statusUtils');
const { buildManualAttendanceTimestamps, evaluateEntryLateness } = require('../../utils/attendanceUtils');
const { processAutoCheckout } = require('../../jobs/attendanceCron');

// ============================================
// RUTAS PARA EL KIOSCO (API KEY)
// ============================================

// Validar rostro
router.post('/validate', requireApiKey, async (req, res) => {
  try {
    const { descriptor } = req.body;
    
    if (!descriptor || !Array.isArray(descriptor)) {
      return res.status(400).json({ error: 'Descriptor inválido' });
    }

    const { getDeviceByToken } = require('../../utils/authHelpers');
    const { runWithTenantContext } = require('../../middlewares/tenantContext');
    const { euclideanDistance, getFaceCache, syncCompanyCache } = require('../../utils/faceMath');

    // Resolver dispositivo y su empresa correspondiente
    const deviceToken = req.headers['x-device-token'] || req.body?.deviceToken;
    let device = req.device;
    if (!device && deviceToken) {
      device = await getDeviceByToken(deviceToken);
    }

    const companyId = device?.companyId || null;

    if (!companyId) {
      return res.status(400).json({
        error: 'DEVICE_COMPANY_REQUIRED',
        message: 'Dispositivo no asociado a ninguna empresa. Acceso rechazado.'
      });
    }

    // Obtener la caché de rostros exclusivamente de la empresa activa
    let cachedUsers = getFaceCache(companyId);
    // Si la caché en memoria está vacía para esta empresa, sincronizarla al vuelo
    if (!cachedUsers || cachedUsers.length === 0) {
      await syncCompanyCache(companyId);
      cachedUsers = getFaceCache(companyId);
    }

    let bestMatch = { id: null, name: null, distance: Infinity };

    // Comparar en memoria exclusivamente contra los rostros de su propia empresa
    for (const user of cachedUsers) {
      if (!user.descriptor || user.descriptor.length === 0) continue;
      
      const distance = euclideanDistance(descriptor, user.descriptor);
      if (distance < bestMatch.distance) {
        bestMatch = { id: user.id, name: user.name, distance };
      }
    }

    // Umbral de validación configurado por la empresa
    let threshold = 0.45;
    try {
      const settings = companyId
        ? await prisma.systemSettings.findFirst({ where: { companyId } })
        : await prisma.systemSettings.findFirst();

      if (settings && typeof settings.faceConfidenceThreshold === 'number') {
        threshold = 1.0 - (settings.faceConfidenceThreshold * 0.6);
      }
    } catch (e) {
      // Usar umbral estándar si no hay contexto
    }

    if (bestMatch.distance <= threshold && bestMatch.id) {
      // Retornar datos del empleado validado dentro del contexto de la empresa
      const fetchEmployee = async () => {
        return prisma.employee.findUnique({
          where: { id: bestMatch.id },
          select: { id: true, firstName: true, lastName: true, identifier: true }
        });
      };

      const employeeInfo = companyId
        ? await runWithTenantContext({ companyId }, fetchEmployee)
        : await fetchEmployee();

      return res.json({ 
        match: true, 
        user: bestMatch.name, 
        employee: employeeInfo,
        distance: bestMatch.distance
      });
    }

    return res.json({ match: false, distance: bestMatch.distance });
  } catch (error) {
    console.error('Error en /validate:', error);
    res.status(500).json({ error: 'Error del servidor' });
  }
});

// Obtener contexto de asistencia del empleado
router.get('/context/:employeeId', requireApiKey, async (req, res) => {
  try {
    const { employeeId } = req.params;
    const deviceToken = req.headers['x-device-token'] || req.query.deviceToken;
    const { getDeviceByToken } = require('../../utils/authHelpers');
    const { runWithTenantContext } = require('../../middlewares/tenantContext');

    let device = req.device;
    if (!device && deviceToken) {
      device = await getDeviceByToken(deviceToken);
    }

    if (!device) {
      return res.status(401).json({ error: 'DEVICE_UNAUTHORIZED', message: 'Token de dispositivo no proporcionado o inválido.' });
    }
    if (!device.isActive) {
      return res.status(403).json({ error: 'DEVICE_DEACTIVATED', message: 'Dispositivo dado de baja.' });
    }
    if (device.isBlocked) {
      return res.status(403).json({ error: 'DEVICE_BLOCKED', message: 'Dispositivo bloqueado temporalmente.' });
    }

    const companyId = device.companyId;

    return await runWithTenantContext({ companyId, deviceId: device.id }, async () => {
      // 1. Obtener empleado con sus turnos y departamento
      const employee = await prisma.employee.findUnique({
        where: { id: employeeId },
        include: {
          shifts: { include: { shift: true } },
          department: {
            include: { shifts: { include: { shift: true } } }
          }
        }
      });

      if (!employee) return res.status(404).json({ error: 'Empleado no encontrado' });

      // Self-Healing asíncrono no bloqueante (no frena la respuesta UI del kiosko)
      processAutoCheckout(employeeId, companyId).catch(err => {
        console.warn('[attendance/context] Fallo no fatal en auto-cierre:', err.message);
      });

      const settings = await prisma.systemSettings.findFirst({
        where: { companyId }
      }).catch(() => null);

      const tz = settings?.timezone || DEFAULT_TZ;
      const startOfDay = getStartOfDay(new Date(), tz);

      // 2. Obtener registro de hoy
      const todayRecord = await prisma.attendanceRecord.findFirst({
        where: {
          employeeId,
          date: startOfDay
        }
      });

      // 3. Resolver turnos disponibles (Cascada segura con .filter(Boolean))
      let availableShifts = [];
      if (employee.shifts && employee.shifts.length > 0) {
        availableShifts = employee.shifts.map(es => es.shift).filter(Boolean);
      } else if (employee.department && employee.department.shifts && employee.department.shifts.length > 0) {
        availableShifts = employee.department.shifts.map(ds => ds.shift).filter(Boolean);
      }

      if (availableShifts.length === 0) {
        availableShifts = [{
          id: -1,
          name: 'Horario Global',
          startTime: `${(settings?.workdayStartHour ?? 8).toString().padStart(2, '0')}:${(settings?.workdayStartMinute ?? 0).toString().padStart(2, '0')}`,
          endTime: `${(settings?.workdayEndHour ?? 17).toString().padStart(2, '0')}:${(settings?.workdayEndMinute ?? 0).toString().padStart(2, '0')}`,
          tolerance: settings?.latenessToleranceMin ?? 15
        }];
      }

      // 4. Armar contexto
      return res.json({
        hasEntrada: !!(todayRecord && todayRecord.entrada),
        hasReceso: !!(todayRecord && todayRecord.recesoInicio && !todayRecord.recesoFin),
        hasSalida: !!(todayRecord && todayRecord.salida),
        hasHorasExtra: !!(todayRecord && todayRecord.overtimeMinutes > 0),
        salidaTime: todayRecord ? todayRecord.salida : null,
        overtimeMinutes: todayRecord ? todayRecord.overtimeMinutes : 0,
        availableShifts,
        currentShiftId: todayRecord ? todayRecord.shiftId : (availableShifts[0]?.id ?? null)
      });
    });

  } catch (error) {
    console.error('Error fetching context:', error);
    res.status(500).json({ error: 'Error del servidor' });
  }
});

// Registrar acción de asistencia
router.post('/register', requireApiKey, async (req, res) => {
  try {
    const { employeeId, action, shiftId, reason, overtime } = req.body;
    
    if (!employeeId || !action) {
      return res.status(400).json({ error: 'employeeId y action son obligatorios' });
    }

    const { getDeviceByToken } = require('../../utils/authHelpers');
    const { runWithTenantContext } = require('../../middlewares/tenantContext');

    const deviceToken = req.headers['x-device-token'] || req.body?.deviceToken;
    let device = req.device;

    if (!device && deviceToken) {
      device = await getDeviceByToken(deviceToken);
    }

    if (!device) {
      return res.status(401).json({ error: 'DEVICE_UNAUTHORIZED', message: 'Se requiere token de dispositivo válido para checadas.' });
    }

    if (!device.isActive) {
      return res.status(403).json({
        error: device.deactivatedReason 
          ? `Dispositivo dado de baja: ${device.deactivatedReason}` 
          : 'Este dispositivo checador ha sido dado de baja.'
      });
    }
    if (device.isBlocked) {
      return res.status(403).json({
        error: device.blockedReason 
          ? `Dispositivo bloqueado temporalmente: ${device.blockedReason}` 
          : 'Este dispositivo checador se encuentra bloqueado temporalmente por administración.'
      });
    }

    const companyId = device.companyId;
    const deviceId = device.id;

    return await runWithTenantContext({ companyId, deviceId }, async () => {
      // Validar pertenencia del empleado a la empresa del dispositivo
      const targetEmployee = await prisma.employee.findUnique({
        where: { id: employeeId },
        select: { id: true, companyId: true, departmentId: true, firstName: true, lastName: true, identifier: true }
      });

      if (!targetEmployee) {
        return res.status(404).json({
          error: 'Empleado no encontrado'
        });
      }

      const now = new Date();
      await prisma.device.update({ 
        where: { id: deviceId }, 
        data: { lastSeenAt: now, status: 'ONLINE' } 
      }).catch(() => {});

      const settings = await prisma.systemSettings.findFirst();
      const tz = settings?.timezone || DEFAULT_TZ;

      // Self-Healing
      if (action === 'entrada') {
        await processAutoCheckout(employeeId, companyId);
      }

      const startOfDay = getStartOfDay(now, tz);
      let record = await prisma.attendanceRecord.findFirst({
        where: { employeeId, date: startOfDay }
      });

      if (action === 'entrada') {
        if (record && record.entrada) return res.status(400).json({ error: 'Ya tiene entrada registrada' });

        const {
          resolvedShiftId,
          isLate,
          lateMinutes,
          isRestDayWork,
          isHolidayWork
        } = await evaluateEntryLateness({
          prismaClient: prisma,
          employeeId,
          companyId,
          entradaDate: now,
          startOfDay,
          shiftId,
          settings,
          tz,
          employeeDepartmentId: targetEmployee.departmentId ?? null
        });

        if (!record) {
          record = await prisma.attendanceRecord.create({
            data: {
              companyId,
              employeeId,
              date: startOfDay,
              entrada: now,
              shiftId: resolvedShiftId,
              isLate,
              lateMinutes,
              deviceId
            }
          });
        } else {
          record = await prisma.attendanceRecord.update({
            where: { id: record.id },
            data: {
              entrada: now,
              shiftId: resolvedShiftId,
              isLate,
              lateMinutes,
              deviceId
            }
          });
        }

        if (isLate && lateMinutes > 0) {
          const msg = `${targetEmployee.firstName} ${targetEmployee.lastName} registró su entrada con ${lateMinutes} minuto${lateMinutes > 1 ? 's' : ''} de tardanza.`;
          
          await prisma.notification.create({
            data: {
              companyId,
              title: 'Llegada Tardía',
              message: msg,
              type: 'WARNING',
              category: 'attendance',
              entityId: employeeId
            }
          });

          const appModule = require('../../app');
          if (appModule.emitNotification) {
            appModule.emitNotification({
              title: 'Llegada Tardía',
              message: msg,
              type: 'WARNING',
              category: 'attendance',
              entityId: employeeId,
              companyId
            });
          }
        }

      } else if (action === 'salida') {
        if (!record) return res.status(400).json({ error: 'No hay registro de entrada' });
        record = await prisma.attendanceRecord.update({
          where: { id: record.id },
          data: { salida: now, deviceId }
        });
      } else if (action === 'recesoInicio') {
        if (!record) return res.status(400).json({ error: 'No hay registro de entrada' });
        record = await prisma.attendanceRecord.update({
          where: { id: record.id },
          data: { recesoInicio: now, deviceId }
        });
      } else if (action === 'recesoFin') {
        if (!record) return res.status(400).json({ error: 'No hay registro de entrada' });
        record = await prisma.attendanceRecord.update({
          where: { id: record.id },
          data: { recesoFin: now, deviceId }
        });
      } else {
        return res.status(400).json({ error: 'Acción inválida' });
      }

      res.json(record);
    });

  } catch (error) {
    console.error('Error in register:', error);
    res.status(500).json({ error: 'Error del servidor' });
  }
});


// Refrescar caché en memoria manualmente
router.post('/refresh-cache', requireApiKey, async (req, res) => {
  await syncFaceCache();
  const { emitCacheRefresh } = require('../../app');
  if (emitCacheRefresh) emitCacheRefresh();
  res.json({ message: 'Caché refrescado exitosamente', count: global.cachedUsers.length });
});

// ============================================
// RUTAS PARA EL DASHBOARD (JWT)
// Soporte de consultas por fecha individual ('date') o rangos ('startDate', 'endDate')
// para consolidación de asistencia por Día, Semana, Mes y Año.
// ============================================

router.get('/', requireJwt, async (req, res) => {
  try {
    const { date, startDate, endDate } = req.query;
    
    let whereClause = {};
    let eventWhereClause = { status: 'ACTIVE' };

    let sDate = startDate || date;
    let eDate = endDate || date;

    if (sDate && eDate) {
      const startOfDay = new Date(`${sDate}T00:00:00.000Z`);
      const endOfDay = new Date(`${eDate}T23:59:59.999Z`);
      
      whereClause = {
        date: {
          gte: startOfDay,
          lte: endOfDay,
        }
      };

      eventWhereClause.OR = [
        {
          date: { lte: endOfDay },
          dateTo: { gte: startOfDay }
        },
        {
          date: { gte: startOfDay, lte: endOfDay }
        }
      ];
    } else if (sDate) {
      const startOfDay = new Date(`${sDate}T00:00:00.000Z`);
      const endOfDay = new Date(`${sDate}T23:59:59.999Z`);
      whereClause = {
        date: {
          gte: startOfDay,
          lte: endOfDay,
        }
      };
      eventWhereClause.OR = [
        {
          date: { lte: endOfDay },
          dateTo: { gte: startOfDay }
        },
        {
          date: { gte: startOfDay, lte: endOfDay }
        }
      ];
    }

    const records = await prisma.attendanceRecord.findMany({
      where: whereClause,
      include: { 
        employee: {
          include: { department: true }
        },
        shift: true
      },
      orderBy: [
        { date: 'desc' },
        { createdAt: 'desc' }
      ]
    });

    const events = await prisma.eventRequest.findMany({
      where: eventWhereClause,
      include: {
        employee: {
          include: { department: true }
        }
      }
    });

    res.json({ records, events });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error al obtener registros' });
  }
});

// Consultar estado consolidado de asistencias por rango con snapshots inmutables
router.get('/status-range', requireJwt, async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    const { startDate, endDate, departmentId, employeeId } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: 'Se requiere contexto de empresa (tenant)' });
    }
    if (!startDate || !endDate) {
      return res.status(400).json({ error: 'startDate y endDate son obligatorios (YYYY-MM-DD)' });
    }

    const results = await getCompanyAttendanceRangeStatus({
      companyId,
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      departmentId: departmentId ? parseInt(departmentId, 10) : null,
      employeeId: employeeId || null
    });

    res.json(results);
  } catch (error) {
    console.error('Error fetching attendance status range:', error);
    res.status(500).json({ error: 'Error al consultar estado de asistencias' });
  }
});

// Registrar o completar asistencia manualmente desde el Dashboard (ej. cirugía ocular, falla biométrica)
router.post('/manual', requireAuth, requireRole(['SUPER_ADMIN', 'CORPORATE_ADMIN', 'ADMIN', 'SUPERVISOR']), async (req, res) => {
  try {
    const ctx = getTenantContext();
    const companyId = ctx?.companyId || req.user?.companyId;

    if (!companyId) {
      return res.status(400).json({ error: 'Se requiere contexto de empresa (tenant) para registrar asistencia manual.' });
    }

    const {
      employeeId,
      date,
      entradaTime,
      salidaTime,
      recesoInicioTime,
      recesoFinTime,
      salidaNextDay = false,
      shiftId = null,
      reason
    } = req.body;

    if (!employeeId || !date) {
      return res.status(400).json({ error: 'employeeId y date son obligatorios.' });
    }

    if (!reason || typeof reason !== 'string' || reason.trim().length < 3) {
      return res.status(400).json({ error: 'Debes indicar un motivo válido de al menos 3 caracteres.' });
    }

    const targetEmployee = await prisma.employee.findUnique({
      where: { id: employeeId },
      include: {
        shifts: { include: { shift: true } },
        department: {
          include: { shifts: { include: { shift: true } } }
        }
      }
    });

    if (!targetEmployee) {
      return res.status(404).json({ error: 'Empleado no encontrado en esta empresa.' });
    }

    const settings = await prisma.systemSettings.findFirst({
      where: { companyId }
    });
    const tz = settings?.timezone || DEFAULT_TZ;

    const existingRecord = await prisma.attendanceRecord.findFirst({
      where: {
        employeeId,
        date: new Date(`${date}T00:00:00.000Z`)
      }
    });

    const parsed = buildManualAttendanceTimestamps({
      date,
      entradaTime,
      salidaTime,
      recesoInicioTime,
      recesoFinTime,
      salidaNextDay: Boolean(salidaNextDay),
      timeZone: tz,
      existingRecord
    });

    if (parsed.error) {
      return res.status(400).json({ error: parsed.error });
    }

    const effectiveShiftId = shiftId && shiftId !== -1 ? shiftId : (existingRecord?.shiftId || null);
    const {
      resolvedShiftId,
      targetShift,
      isLate,
      lateMinutes
    } = await evaluateEntryLateness({
      prismaClient: prisma,
      employeeId,
      companyId,
      entradaDate: parsed.entrada,
      startOfDay: parsed.startOfDay,
      shiftId: effectiveShiftId,
      settings,
      tz,
      employeeDepartmentId: targetEmployee.departmentId ?? null
    });

    const trimmedReason = reason.trim();
    const adminName = req.user.name || req.user.email || 'Administrador';

    const recordData = {
      entrada: parsed.entrada,
      salida: parsed.salida,
      recesoInicio: parsed.recesoInicio,
      recesoFin: parsed.recesoFin,
      shiftId: resolvedShiftId,
      isLate,
      lateMinutes,
      isAutoClosed: parsed.salida ? false : (existingRecord?.isAutoClosed ?? false),
      isManual: true,
      manualReason: trimmedReason,
      registeredById: req.user.id,
      registeredByName: adminName
    };

    let savedRecord;
    if (existingRecord) {
      savedRecord = await prisma.attendanceRecord.update({
        where: { id: existingRecord.id },
        data: recordData,
        include: {
          employee: { include: { department: true } },
          shift: true
        }
      });
    } else {
      savedRecord = await prisma.attendanceRecord.create({
        data: {
          companyId,
          employeeId,
          date: parsed.startOfDay,
          deviceId: null,
          ...recordData
        },
        include: {
          employee: { include: { department: true } },
          shift: true
        }
      });
    }

    // Sincronizar snapshot AttendanceDayStatus si ya existía (ej. marcado como FALTA ayer) o es día pasado
    const existingSnapshot = await prisma.attendanceDayStatus.findFirst({
      where: { companyId, employeeId, date: parsed.startOfDay }
    });
    const todayStart = getStartOfDay(new Date(), tz);
    if (existingSnapshot || parsed.startOfDay.getTime() < todayStart.getTime()) {
      const [holidays, empEvents] = await Promise.all([
        prisma.companyHoliday.findMany({ where: { companyId, date: parsed.startOfDay } }),
        prisma.eventRequest.findMany({
          where: {
            companyId,
            employeeId,
            status: 'ACTIVE',
            OR: [
              { date: parsed.startOfDay },
              { date: { lte: parsed.startOfDay }, dateTo: { gte: parsed.startOfDay } }
            ]
          }
        })
      ]);

      const assignedShift = targetShift || targetEmployee.shifts?.[0]?.shift || targetEmployee.department?.shifts?.[0]?.shift || null;
      const dayEval = evaluateEmployeeDayStatus({
        employee: targetEmployee,
        shift: assignedShift,
        attendanceRecord: savedRecord,
        events: empEvents,
        holidays,
        date: parsed.startOfDay,
        timeZone: tz,
        settings
      });

      await persistDayStatusSnapshot(prisma, {
        companyId,
        employeeId,
        date: parsed.startOfDay,
        statusData: dayEval,
        lastModifiedById: req.user.id,
        lastModifiedReason: `Asistencia manual: ${trimmedReason}`
      });
    }

    await prisma.adminAuditLog.create({
      data: {
        companyId,
        action: existingRecord ? 'UPDATE_MANUAL_ATTENDANCE' : 'CREATE_MANUAL_ATTENDANCE',
        performedById: req.user.id,
        performedByName: adminName,
        targetName: `${targetEmployee.firstName} ${targetEmployee.lastName}`.trim(),
        targetEmail: `${date} | ${trimmedReason}`.slice(0, 190)
      }
    }).catch(err => console.warn('[Attendance Manual] Error registrando auditoría:', err.message));

    return res.status(existingRecord ? 200 : 201).json({
      message: existingRecord
        ? 'Registro de asistencia actualizado manualmente.'
        : 'Asistencia manual registrada exitosamente.',
      record: savedRecord
    });
  } catch (error) {
    console.error('Error in POST /attendance/manual:', error);
    return res.status(500).json({ error: 'Error al registrar asistencia manual' });
  }
});

module.exports = router;
