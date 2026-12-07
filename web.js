import express from 'express';
import multer from 'multer';
import { randomInt } from 'node:crypto';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------
// CONFIGURACAO
// ---------------------------------------------------------------
const PORTA = Number(process.env.PORT) || 3000;
const VALIDADE_MS = 24 * 60 * 60 * 1000; // codigo vale 24 horas
const MAX_MB = 50;                        // tamanho maximo do video
const MAX_UPLOADS_POR_HORA = 10;          // limite por IP
export const SEGUNDOS_PADRAO = 5;         // duracao padrao da figurinha
export const SEGUNDOS_MAX = 10;           // maximo que o site deixa escolher
// ---------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PASTA_UPLOADS = path.join(__dirname, 'uploads');
const ARQUIVO_INDICE = path.join(PASTA_UPLOADS, 'indice.json');
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I para nao confundir

// O index.js preenche o numero do bot quando conecta (para o botao "Abrir no WhatsApp").
export const estado = { numeroBot: null };

let indice = {}; // { CODIGO: { arquivo, criado, segundos } }

async function carregarIndice() {
  try {
    indice = JSON.parse(await readFile(ARQUIVO_INDICE, 'utf8'));
  } catch {
    indice = {};
  }
}

async function salvarIndice() {
  await writeFile(ARQUIVO_INDICE, JSON.stringify(indice, null, 2));
}

function gerarCodigo() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 6; i++) c += ALFABETO[randomInt(ALFABETO.length)];
    if (!indice[c]) return c;
  }
}

function limitarSegundos(valor) {
  const n = Math.round(Number(valor));
  if (!Number.isFinite(n)) return SEGUNDOS_PADRAO;
  return Math.min(SEGUNDOS_MAX, Math.max(1, n));
}

// Devolve { caminho, segundos } se o codigo existir e nao tiver expirado.
export function buscarCodigo(codigo) {
  const item = indice[String(codigo || '').toUpperCase()];
  if (!item) return null;
  if (Date.now() - item.criado > VALIDADE_MS) return null;
  const caminho = path.join(PASTA_UPLOADS, item.arquivo);
  if (!existsSync(caminho)) return null;
  return { caminho, segundos: limitarSegundos(item.segundos) };
}

// Apaga o video e o codigo (chamado depois que a figurinha foi enviada).
export async function consumirCodigo(codigo) {
  const c = String(codigo || '').toUpperCase();
  const item = indice[c];
  if (!item) return;
  delete indice[c];
  await rm(path.join(PASTA_UPLOADS, item.arquivo), { force: true });
  await salvarIndice();
}

async function limparExpirados() {
  let mudou = false;
  for (const [codigo, item] of Object.entries(indice)) {
    if (Date.now() - item.criado > VALIDADE_MS) {
      await rm(path.join(PASTA_UPLOADS, item.arquivo), { force: true });
      delete indice[codigo];
      mudou = true;
    }
  }
  if (mudou) await salvarIndice();
}

// limite simples de uploads por IP
const usoPorIp = new Map();
function dentroDoLimite(ip) {
  const agora = Date.now();
  const lista = (usoPorIp.get(ip) || []).filter((t) => agora - t < 60 * 60 * 1000);
  if (lista.length >= MAX_UPLOADS_POR_HORA) {
    usoPorIp.set(ip, lista);
    return false;
  }
  lista.push(agora);
  usoPorIp.set(ip, lista);
  return true;
}

export async function iniciarWeb() {
  await mkdir(PASTA_UPLOADS, { recursive: true });
  await carregarIndice();
  await limparExpirados();
  setInterval(() => limparExpirados().catch(() => {}), 10 * 60 * 1000);

  const upload = multer({
    storage: multer.diskStorage({
      destination: PASTA_UPLOADS,
      filename: (req, file, cb) => {
        const ext = (path.extname(file.originalname) || '.mp4').replace(/[^.a-zA-Z0-9]/g, '').slice(0, 8);
        cb(null, `${Date.now()}-${randomInt(1_000_000)}${ext}`);
      },
    }),
    limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => {
      if (file.mimetype.startsWith('video/')) cb(null, true);
      else cb(new Error('Envie apenas arquivos de video.'));
    },
  });

  const app = express();
  app.disable('x-powered-by');

  app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'site.html')));

  app.get('/api/info', (req, res) => {
    res.json({
      numeroBot: estado.numeroBot,
      validadeHoras: VALIDADE_MS / 3600000,
      maxMB: MAX_MB,
      segundosPadrao: SEGUNDOS_PADRAO,
      segundosMax: SEGUNDOS_MAX,
    });
  });

  app.post('/api/upload', (req, res) => {
    if (!dentroDoLimite(req.ip)) {
      return res.status(429).json({ erro: 'Muitos envios. Tente de novo mais tarde.' });
    }
    upload.single('video')(req, res, async (err) => {
      if (err) {
        const msg = err.code === 'LIMIT_FILE_SIZE' ? `Video maior que ${MAX_MB} MB.` : err.message;
        return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ erro: msg });
      }
      if (!req.file) return res.status(400).json({ erro: 'Nenhum video recebido.' });

      const codigo = gerarCodigo();
      const segundos = limitarSegundos(req.body?.segundos);
      indice[codigo] = { arquivo: req.file.filename, criado: Date.now(), segundos };
      await salvarIndice();
      res.json({ codigo, segundos, validadeHoras: VALIDADE_MS / 3600000, numeroBot: estado.numeroBot });
    });
  });

  // Se a porta estiver ocupada, tenta a proxima (ate 10 vezes).
  const ouvir = (porta, tentativas) => {
    const servidor = app.listen(porta, '0.0.0.0');
    servidor.once('listening', () => {
      console.log(`🌐 Site no ar: http://localhost:${porta}`);
      for (const lista of Object.values(os.networkInterfaces())) {
        for (const i of lista || []) {
          if (i.family === 'IPv4' && !i.internal) {
            console.log(`   Pelo celular (mesmo Wi-Fi): http://${i.address}:${porta}`);
          }
        }
      }
    });
    servidor.once('error', (e) => {
      if (e.code === 'EADDRINUSE' && tentativas > 0) {
        console.log(`Porta ${porta} ocupada (talvez outro bot aberto), tentando ${porta + 1}...`);
        ouvir(porta + 1, tentativas - 1);
      } else {
        throw e;
      }
    });
  };
  ouvir(PORTA, 10);
}