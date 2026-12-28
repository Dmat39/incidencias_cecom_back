/**
 * Vincula las cuentas de CECOM que no tienen DNI con el personal de Gestionate, por nombre completo.
 * Solo vincula cuando hay una única persona con ese nombre; el resto se lista para revisarlo a mano
 * (Usuarios → Editar → DNI). Si esa persona no está ACTIVA, su cuenta deja de entrar al vincularla:
 * esas se listan aparte para confirmarlas antes de aplicar.
 *
 *   npx ts-node scripts/vincular-usuarios.ts             (solo muestra)
 *   npx ts-node scripts/vincular-usuarios.ts --aplicar
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
// Sin tildes y con las palabras ordenadas: da igual "PEREZ JUAN" que "Juan Pérez"
const clave = (s: string) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z ]/g, ' ')
    .trim().split(/\s+/).sort().join(' ');

async function main() {
  const aplicar = process.argv.includes('--aplicar');
  const personal = new Map<string, { dni: string; estado: string }[]>();
  for (const p of await prisma.personal.findMany({ select: { dni: true, nombres: true, apellidos: true, estado: true } })) {
    const k = clave(`${p.nombres} ${p.apellidos}`);
    personal.set(k, [...(personal.get(k) ?? []), p]);
  }
  if (!personal.size) throw new Error('La tabla personal está vacía: arranca primero el backend para que se llene.');

  const ocupados = new Set(
    (await prisma.usuario.findMany({ where: { dni: { not: null } }, select: { dni: true } })).map((u) => u.dni),
  );
  const cuentas = await prisma.usuario.findMany({ where: { dni: null }, orderBy: { username: 'asc' } });
  const revisar: { usuario: string | null; nombre: string; motivo: string }[] = [];
  const sinAcceso: { usuario: string | null; nombre: string; estado: string }[] = [];
  let vinculadas = 0;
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
