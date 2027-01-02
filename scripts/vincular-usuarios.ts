/**
 * Vincula las cuentas de CECOM que no tienen DNI con el personal de Gestionate, por nombre completo.
 * Solo vincula cuando hay una única persona con ese nombre; el resto se lista para revisarlo a mano
 * (Usuarios → Editar → DNI). Si esa persona no está ACTIVA, su cuenta deja de entrar al vincularla:
 * esas se listan aparte para confirmarlas antes de aplicar.
 *
 *   npx ts-node scripts/vincular-usuarios.ts             (solo muestra)
 *   npx ts-node scripts/vincular-usuarios.ts --aplicar
 *
 * Con --lista=ARCHIVO.csv resuelve antes las cuentas revisadas a mano. No va en Git: tiene DNI. Columnas:
 *   usuario;dni;cargo       usuario;12345678;    → la vincula con ese DNI
 *                           usuario;;Subgerente  → autoridad que no está en Gestionate: entra sin DNI
 *                           usuario;quitar;      → elimina la cuenta, solo si no registró incidencias ni evidencias
 */
import { readFileSync } from 'fs';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
// Sin tildes y con las palabras ordenadas: da igual "PEREZ JUAN" que "Juan Pérez"
const clave = (s: string) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z ]/g, ' ')
    .trim().split(/\s+/).sort().join(' ');

async function main() {
  const aplicar = process.argv.includes('--aplicar');
  const archivo = process.argv.find((a) => a.startsWith('--lista='))?.slice('--lista='.length);
  const personal = new Map<string, { dni: string; estado: string }[]>();
  for (const p of await prisma.personal.findMany({ select: { dni: true, nombres: true, apellidos: true, estado: true } })) {
    const k = clave(`${p.nombres} ${p.apellidos}`);
    personal.set(k, [...(personal.get(k) ?? []), p]);
  }
  if (!personal.size) throw new Error('La tabla personal está vacía: arranca primero el backend para que se llene.');

  const ocupados = new Set(
    (await prisma.usuario.findMany({ where: { dni: { not: null } }, select: { dni: true } })).map((u) => u.dni),
  );
  const revisar: { usuario: string | null; nombre: string; motivo: string }[] = [];
  const sinAcceso: { usuario: string | null; nombre: string; estado: string }[] = [];
  let vinculadas = 0;

  const resueltas = new Set<number>();
  const deLista: { usuario: string; resultado: string }[] = [];
  const filas = !archivo ? [] : readFileSync(archivo, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).slice(1)
    .filter((l) => l.trim()).map((l) => l.split(';').map((c) => c.trim()));
  // Primero lo que se quita: puede liberar el DNI que usa otra fila
  filas.sort((a, b) => Number(b[1] === 'quitar') - Number(a[1] === 'quitar'));
  for (const [usuario, dni = '', cargo = ''] of filas) {
    const anotar = (resultado: string) => deLista.push({ usuario, resultado });
    const u = await prisma.usuario.findUnique({
      where: { username: usuario }, include: { _count: { select: { incidencias: true, evidencias: true } } },
    });
    if (!u) { anotar('No existe esa cuenta: nada que hacer'); continue; }
    if (dni === 'quitar') {
      if (usuario === 'admin' || u._count.incidencias || u._count.evidencias) {
        anotar('NO se quita: tiene registros. Deshabilítala desde Usuarios');
        continue;
      }
      if (aplicar) await prisma.usuario.delete({ where: { id: u.id } });
      if (u.dni) ocupados.delete(u.dni);
      resueltas.add(u.id);
      anotar('Se quita');
    } else if (dni) {
      const p = await prisma.personal.findUnique({ where: { dni }, select: { estado: true, nombres: true, apellidos: true } });
      if (u.dni === dni) { anotar('Ya estaba vinculada'); continue; }
      if (u.dni || !p || ocupados.has(dni)) {
        anotar(u.dni ? 'NO: ya tiene otro DNI' : p ? 'NO: ese DNI ya lo usa otra cuenta' : 'NO: ese DNI no está en Gestionate');
        resueltas.add(u.id);
        continue;
      }
      if (aplicar) await prisma.usuario.update({ where: { id: u.id }, data: { dni, cargoAutoridad: null, dniPendiente: null } });
      ocupados.add(dni);
      resueltas.add(u.id);
      anotar(`Se vincula con ${p.nombres} ${p.apellidos}${p.estado === 'ACTIVO' ? '' : ` (${p.estado}: no entra)`}`);
    } else if (cargo && !u.dni) {
      if (aplicar) await prisma.usuario.update({ where: { id: u.id }, data: { cargoAutoridad: cargo, dniPendiente: null } });
      resueltas.add(u.id);
      anotar(`Autoridad: ${cargo}`);
    } else {
      anotar(u.dni ? 'NO: tiene DNI, entra por Gestionate' : 'NO: falta el DNI o el cargo');
    }
  }
  if (archivo) {
    console.log(aplicar ? 'De la lista:' : 'De la lista (sin aplicar):');
    console.table(deLista);
  }

  const cuentas = (await prisma.usuario.findMany({ where: { dni: null, cargoAutoridad: null, dniPendiente: null }, orderBy: { username: 'asc' } }))
    .filter((u) => !resueltas.has(u.id) && u.username !== 'admin');
  for (const u of cuentas) {
    const nombre = `${u.nombres} ${u.apellidos ?? ''}`.trim();
    const hallados = personal.get(clave(nombre)) ?? [];
    const motivo =
      hallados.length === 0 ? 'No está en Gestionate'
      : hallados.length > 1 ? `${hallados.length} personas con ese nombre`
      : ocupados.has(hallados[0].dni) ? 'Esa persona ya tiene otra cuenta'
      : null;
    if (motivo) {
      revisar.push({ usuario: u.username, nombre, motivo });
      continue;
    }
    ocupados.add(hallados[0].dni);
    if (hallados[0].estado !== 'ACTIVO') sinAcceso.push({ usuario: u.username, nombre, estado: hallados[0].estado });
    if (aplicar) await prisma.usuario.update({ where: { id: u.id }, data: { dni: hallados[0].dni } });
    vinculadas++;
  }
  console.log(`${aplicar ? 'Vinculadas' : 'Se vincularían'}: ${vinculadas} de ${cuentas.length}`);
  if (sinAcceso.length) {
    console.log(`${aplicar ? 'Ya no entran' : 'Dejarían de entrar'} por no estar activos: ${sinAcceso.length}`);
    console.table(sinAcceso);
  }
  if (revisar.length) {
    console.log(`Por revisar a mano: ${revisar.length}`);
    console.table(revisar);
  }
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
