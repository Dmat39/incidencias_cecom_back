import { BadRequestException, HttpException, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { UsuarioSesion } from '../auth/alcance';
import { CorreoService, type Adjunto } from '../correo/correo.service';
import { bloqueoGestionate } from '../gestionate/personal';
import { IncidenciasGateway } from '../incidencias/incidencias.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { correoDeCaso, textoDeCaso, type Caso } from './derivacion-mensaje';
import type { DerivarDto } from './dto/derivar.dto';
import { HistorialAppService, type Clase, type Fila } from './historial-app.service';
import { PanicoAppService } from './panico-app.service';
import { ReportesAppService } from './reportes-app.service';
import { TurnosService } from './turnos.service';

const MAX_ADJUNTOS_BYTES = 15 * 1024 * 1024; // Gmail rechaza más de 25 MB ya codificados
// Direcciones por día: comparten la cuenta con los códigos de acceso
const maxCorreosDia = () => Number(process.env.DERIVACIONES_CORREO_DIA) || 80;
const DIA_MS = 24 * 60 * 60_000;
const REINTENTO_MS = 10_000;

/** Las áreas sin tipos envían todo como "Por definir": se nombra por quién lo reporta. */
const tituloDe = (f: Fila) =>
  f.clase === 'sos' ? 'Alerta SOS' : f.subtipo.toLowerCase() === 'por definir' ? (f.dato.esPersonal ? `Reporte de ${f.origen}` : 'Reporte de un vecino') : f.subtipo;

/** Pasa un aviso a otra área del sistema, o lo envía por correo o WhatsApp a quien no lo usa. */
@Injectable()
export class DerivacionesService implements OnModuleInit {
  private readonly logger = new Logger(DerivacionesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly historial: HistorialAppService,
    private readonly reportes: ReportesAppService,
    private readonly correo: CorreoService,
    private readonly gateway: IncidenciasGateway,
    private readonly panico: PanicoAppService,
    private readonly turnos: TurnosService,
  ) {}

  /** Si el servidor se reinició mientras salía un correo, no se sabe si llegó: que lo vean y lo reenvíen. */
  async onModuleInit() {
    await this.prisma.derivacion.updateMany({ where: { estado: 'ENVIANDO' }, data: { estado: 'FALLIDO' } });
  }

  async listar(clase: Clase, id: number, user: UsuarioSesion) {
    await this.historial.exigirVisible(clase, id, user);
    return this.prisma.derivacion.findMany({ where: { clase, avisoId: id }, orderBy: { id: 'desc' } });
  }

  async destinos(clase: Clase, id: number, user: UsuarioSesion) {
    const fila = await this.historial.exigirVisible(clase, id, user);
    return this.rolesPorArea(fila.aviso.rolId);
  }

  /**
   * Los roles que atienden cada área y cuántas personas activas tienen. Un rol que recibe de todos
   * no es de ningún área en particular: solo se ofrece si toda su gente es de una misma.
   */
  private async rolesPorArea(actual?: number | null) {
    const [areas, roles] = await Promise.all([
      this.prisma.area.findMany({ where: { habilitado: true }, orderBy: { id: 'asc' }, select: { id: true, codigo: true, nombre: true } }),
      this.prisma.rol.findMany({
        where: { nombre: { not: 'admin' }, permisos: { some: { permiso: { nombre: 'alertas' } } } },
        orderBy: { nombre: 'asc' },
        select: {
          id: true, nombre: true, origenes: true,
          usuarios: { select: { usuario: { select: { username: true, cargoAutoridad: true, dniPendiente: true, habilitado: true, areaId: true, personal: { select: { estado: true } } } } } },
        },
      }),
    ]);
    const conGente = roles.map(({ usuarios, ...r }) => ({
      ...r, gente: usuarios.map((u) => u.usuario).filter((u) => u.habilitado && !bloqueoGestionate(u)),
    }));
    return areas.map((a) => ({
      id: a.id,
      nombre: a.nombre,
      roles: conGente
        .filter((r) => (r.origenes.length ? r.origenes.includes(a.codigo) : r.gente.length > 0 && r.gente.every((u) => u.areaId === a.id)))
        .map((r) => ({ id: r.id, nombre: r.nombre, personas: r.gente.length, actual: r.id === actual })),
    }));
  }

  derivar(clase: Clase, id: number, dto: DerivarDto, user: UsuarioSesion) {
    return this.turnos.enTurno(clase, id, user, () => this.enviar(clase, id, dto, user));
  }

  private async enviar(clase: Clase, id: number, dto: DerivarDto, user: UsuarioSesion) {
    const fila = await this.historial.exigirVisible(clase, id, user);
    if (dto.medio === 'AREA') return this.aArea(clase, id, fila, dto, user);

    const caso = this.caso(fila, !!dto.incluirContacto);
    const comun = { clase, avisoId: id, motivo: dto.motivo, derivadoPor: user.username };
    if (dto.medio === 'WHATSAPP') {
      await this.prisma.derivacion.create({ data: { ...comun, medio: 'WHATSAPP', destino: dto.celular! } });
      // Lo envía la persona desde su propio WhatsApp: el sistema solo deja escrito el mensaje
      return { url: `https://wa.me/51${dto.celular}?text=${encodeURIComponent(textoDeCaso(caso, dto.motivo))}` };
    }

    const { correos, destino, subgerenciaId } = dto.medio === 'SUBGERENCIA'
      ? await this.correosDeArea(dto)
      : { correos: [dto.correo!], destino: dto.correo!, subgerenciaId: null };
    const hoy = await this.prisma.derivacion.findMany({
      where: { medio: 'CORREO', estado: { not: 'FALLIDO' }, createdAt: { gt: new Date(Date.now() - DIA_MS) } }, select: { correos: true },
    });
    const enviados = hoy.reduce((n, d) => n + (d.correos.length || 1), 0);
    if (enviados + correos.length > maxCorreosDia()) throw new HttpException('Hoy ya se derivaron muchos casos por correo. Usa WhatsApp o intenta mañana.', 429);
    const { id: derivacionId } = await this.prisma.derivacion.create({ data: { ...comun, medio: 'CORREO', destino, correos, subgerenciaId, estado: 'ENVIANDO' } });
    // Gmail y los adjuntos pueden tardar: quien deriva no se queda esperando
    void this.enviarCorreo(derivacionId, clase, id, fila, caso, { correos, destino, motivo: dto.motivo }, user);
    return { enviadoA: this.correo.destinoPrueba ?? destino };
  }

  /** Solo direcciones registradas en esa área: lo que llega del navegador no basta. */
  private async correosDeArea({ subgerenciaId, correos = [] }: DerivarDto) {
    const area = await this.prisma.areaDerivacion.findUnique({ where: { id: subgerenciaId } });
    if (!area) throw new BadRequestException('Esa área ya no existe');
    const elegidos = [...new Set(correos)];
    const ajeno = elegidos.find((c) => !area.correos.includes(c));
    if (ajeno) throw new BadRequestException(`${ajeno} ya no está en ${area.nombre}`);
    return { correos: elegidos, subgerenciaId: area.id, destino: `${area.nombre} (${elegidos.join(', ')})` };
  }

  private async enviarCorreo(derivacionId: number, clase: Clase, id: number, fila: Fila, caso: Caso, envio: { correos: string[]; destino: string; motivo: string }, user: UsuarioSesion) {
    let enviado = false;
    let sinAdjuntar = 0;
    try {
      const { adjuntos, omitidos } = await this.adjuntos(id, fila);
      sinAdjuntar = omitidos;
      const mensaje = { para: envio.correos.join(', '), ...correoDeCaso(caso, envio.motivo, omitidos), adjuntos };
      await this.correo.enviar(mensaje).catch(async () => {
        await new Promise((r) => setTimeout(r, REINTENTO_MS));
        return this.correo.enviar(mensaje);
      });
      enviado = true;
    } catch (e: any) {
      this.logger.error(`${clase} #${id}: no salió el correo a ${envio.destino}: ${e.message}`);
    }
    try {
      await this.prisma.derivacion.update({ where: { id: derivacionId }, data: { estado: enviado ? 'ENVIADO' : 'FALLIDO' } });
    } catch (e: any) {
      this.logger.error(`Derivación #${derivacionId}: no se guardó si el correo salió: ${e.message}`);
    }
    this.gateway.emitCorreoDerivado(user.id, { clase, id, destino: envio.destino, enviado, omitidos: sinAdjuntar });
  }

  private async aArea(clase: Clase, id: number, fila: Fila, dto: DerivarDto, user: UsuarioSesion) {
    const area = await this.prisma.area.findFirst({ where: { id: dto.areaId, habilitado: true } });
    if (!area) throw new BadRequestException('El área no existe o está deshabilitada');
    const rol = (await this.rolesPorArea(fila.aviso.rolId)).find((a) => a.id === area.id)?.roles.find((r) => r.id === dto.rolId);
    if (!rol) throw new BadRequestException(`Ese rol no atiende casos de ${area.nombre}`);
    if (rol.actual) throw new BadRequestException('El caso ya lo tiene ese rol');
    if (!rol.personas) throw new BadRequestException('Nadie tiene ese rol todavía: el caso se quedaría sin atender');

    const incidencia = fila.dato.incidenciaCecom;
    await this.prisma.$transaction([
      this.prisma.derivacion.create({
        data: { clase, avisoId: id, medio: 'AREA', areaId: area.id, rolId: rol.id, destino: `${area.nombre} (rol ${rol.nombre})`, motivo: dto.motivo, derivadoPor: user.username },
      }),
      // Con código, su incidencia también cambia de área en Registro general
      ...(incidencia ? [this.prisma.incidencia.update({ where: { id: incidencia.id }, data: { areaId: area.id } })] : []),
    ]);
    this.panico.olvidarLista();
    // Para el rol que lo recibe es un caso nuevo: si siguiera "en atención", su alarma se apagaría sola
    if (fila.registro === 'por_validar') {
      await (clase === 'sos'
        ? this.panico.cambiarEstadoAlerta(id, 'RECIBIDA', user.username, user.username)
        : this.reportes.cambiarEstado(id, 'RECIBIDO', user.username)
      ).catch((e) => this.logger.warn(`${clase} #${id}: no volvió a pendiente: ${e.message}`));
    }
    this.turnos.olvidar(clase, id);
    this.logger.log(`${clase} #${id} derivado a ${area.nombre} (rol ${rol.nombre}) por ${user.username}`);
    this.gateway.emitCasoDerivado(
      { clase, id, titulo: tituloDe(fila), urgente: fila.categoria === 'emergencia', area: area.nombre, motivo: dto.motivo, por: user.username },
      { ...fila.aviso, origen: area.codigo, rolId: rol.id },
    );
    return { area: area.nombre, rol: rol.nombre };
  }

  private caso(fila: Fila, incluirContacto: boolean): Caso {
    const { dato } = fila;
    const comun = { titulo: tituloDe(fila), fecha: fila.fecha, codigo: dato.incidenciaCecom?.codigoIncidencia ?? null };
    if (fila.clase === 'sos') {
      const a = fila.dato;
      return {
        ...comun, descripcion: 'Un vecino activó el botón de pánico', lat: a.latitud!, lng: a.longitud!,
        direccion: a.direccion ?? 'Ver mapa',
        contacto: incluirContacto ? { nombre: a.nombreReportante ?? '—', telefono: a.telefonoReportante ?? '—' } : null,
      };
    }
    const r = fila.dato;
    return {
      ...comun, descripcion: r.descripcion, lat: r.lat, lng: r.lng, direccion: r.direccionAprox ?? 'Ver mapa',
      contacto: incluirContacto ? { nombre: `${r.user.nombres} ${r.user.apellidos}`, telefono: r.user.telefono } : null,
    };
  }

  private async adjuntos(id: number, fila: Fila) {
    const archivos = fila.clase === 'reporte' ? fila.dato.archivos : [];
    const adjuntos: Adjunto[] = [];
    let total = 0;
    for (const a of archivos) {
      if (total + a.tamano > MAX_ADJUNTOS_BYTES) continue;
      try {
        const { stream, nombre, mime } = await this.reportes.abrirArchivo(id, a.id);
        const partes: Buffer[] = [];
        for await (const p of stream) partes.push(p as Buffer);
        const extension = /\.\w+$/.exec(nombre)?.[0] ?? '';
        adjuntos.push({ filename: `${a.tipo.toLowerCase()}-${adjuntos.length + 1}${extension}`, content: Buffer.concat(partes), contentType: mime });
        total += a.tamano;
      } catch (e: any) {
        this.logger.warn(`No se adjuntó el archivo ${a.id} del reporte #${id}: ${e.message}`);
      }
    }
    return { adjuntos, omitidos: archivos.length - adjuntos.length };
  }
}
