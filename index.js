import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  proto,
} from '@whiskeysockets/baileys';
import { sendSoundSticker, installSoundStickerCodec } from 'wa-sound-sticker';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  iniciarWeb,
  buscarCodigo,
  consumirCodigo,
  estado,
  SEGUNDOS_PADRAO,
  SEGUNDOS_MAX,
} from './web.js';

// ---------------------------------------------------------------
// CONFIGURACAO
// ---------------------------------------------------------------
const COMANDO = '!fig';                 // comando normal (obrigatorio em grupos)
// COMANDO SECRETO: so quem sabe a palavra consegue usar. TROQUE por uma so sua!
// (tambem da para definir pela variavel de ambiente COMANDO_SECRETO)
const COMANDO_SECRETO = (process.env.COMANDO_SECRETO || '!zzmaster').toLowerCase();
const SEGUNDOS_ADMIN_MAX = 15;          // maximo de segundos no comando secreto
const NOME_PACOTE = 'Meu Bot';          // nome do pacote que aparece na figurinha
const AUTOR = 'Bot de Figurinhas';      // autor que aparece na figurinha
const MAX_BYTES_STICKER = 900 * 1024;   // limite do WhatsApp para figurinha animada (~1 MB)
// ---------------------------------------------------------------

const logger = pino({ level: 'silent' });

// Ensina o Baileys a ler/escrever figurinhas com som (campo protobuf 134).
try {
  installSoundStickerCodec(proto);
} catch (e) {
  console.warn('Aviso: nao consegui instalar o codec de figurinha com som:', e.message);
}

const limitar = (n, max) => Math.min(max, Math.max(1, Math.round(n)));

// ---------- utilitarios ----------

function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-y', '-loglevel', 'error', ...args]);
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => reject(new Error('ffmpeg nao encontrado. Instale o ffmpeg: ' + e.message)));
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err || `ffmpeg saiu com codigo ${code}`))));
  });
}

// Corta o video nos primeiros `segundos` e reduz o tamanho (mantem o audio original).
async function cortarVideo(entrada, saida, segundos) {
  await ffmpeg([
    '-i', entrada,
    '-t', String(segundos),
    '-vf', "scale='min(720,iw)':-2",
    '-r', '15',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '64k',
    saida,
  ]);
}

// ---- Plano B: figurinha comum + audio separado (usado se a figurinha com som falhar) ----

async function videoParaSticker(entrada, saida, segundos) {
  const tentativas = [
    { fps: 15, q: 50 },
    { fps: 12, q: 35 },
    { fps: 10, q: 25 },
    { fps: 8, q: 15 },
  ];
  for (const { fps, q } of tentativas) {
    const vf =
      `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,` +
      `format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
    await ffmpeg([
      '-i', entrada,
      '-t', String(segundos),
      '-vf', vf,
      '-an',
      '-c:v', 'libwebp',
      '-lossless', '0',
      '-q:v', String(q),
      '-compression_level', '6',
      '-loop', '0',
      saida,
    ]);
    const { size } = await stat(saida);
    if (size <= MAX_BYTES_STICKER) return;
  }
  throw new Error('Nao consegui deixar a figurinha abaixo de 1 MB. Use um tempo menor ou um video mais curto.');
}

async function extrairAudio(entrada, saida, segundos) {
  try {
    await ffmpeg([
      '-i', entrada,
      '-t', String(segundos),
      '-vn',
      '-c:a', 'libopus',
      '-b:a', '32k',
      '-ar', '48000',
      '-ac', '1',
      '-f', 'ogg',
      saida,
    ]);
    const { size } = await stat(saida);
    return size > 0;
  } catch {
    return false;
  }
}

async function planoB(sock, jid, entrada, dir, quoted, segundos) {
  const saidaWebp = path.join(dir, 'sticker.webp');
  const saidaOgg = path.join(dir, 'audio.ogg');
  await videoParaSticker(entrada, saidaWebp, segundos);
  const temAudio = await extrairAudio(entrada, saidaOgg, segundos);
  await sock.sendMessage(jid, { sticker: await readFile(saidaWebp) }, { quoted });
  if (temAudio) {
    await sock.sendMessage(
      jid,
      { audio: await readFile(saidaOgg), mimetype: 'audio/ogg; codecs=opus', ptt: true },
      { quoted }
    );
  }
}

// ---------- leitura das mensagens ----------

function acharVideo(msg) {
  const m = msg.message;
  if (!m) return null;
  if (m.videoMessage) return msg;

  const ctx = m.extendedTextMessage?.contextInfo;
  if (ctx?.quotedMessage?.videoMessage) {
    return {
      key: { remoteJid: msg.key.remoteJid, id: ctx.stanzaId, participant: ctx.participant },
      message: ctx.quotedMessage,
    };
  }
  return null;
}

function textoDaMensagem(msg) {
  const m = msg.message || {};
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.videoMessage?.caption ||
    m.imageMessage?.caption ||
    ''
  ).trim();
}

// ---------- geracao da figurinha ----------

// Recebe o caminho de um video, gera a figurinha com som e envia. Usa o plano B se falhar.
async function gerarFigurinha(sock, jid, entrada, dir, quoted, segundos) {
  const curto = path.join(dir, 'curto.mp4');
  await cortarVideo(entrada, curto, segundos);

  try {
    await sendSoundSticker(sock, jid, {
      filePath: curto,
      useVideoAudio: true,
      fit: 'cover',
      packName: NOME_PACOTE,
      publisher: AUTOR,
      emojis: ['🔊'],
    });
  } catch (e) {
    console.error('Figurinha com som falhou, usando plano B:', e);
    await planoB(sock, jid, entrada, dir, quoted, segundos);
    await sock.sendMessage(
      jid,
      { text: 'Nao consegui montar a figurinha com som (talvez o video nao tenha audio ou o tempo ficou grande demais). Mandei figurinha + audio separados.' },
      { quoted }
    );
  }
}

// Baixa o video de uma mensagem do WhatsApp e gera a figurinha.
async function figurinhaDeVideoDoZap(sock, msg, alvo, segundos) {
  const jid = msg.key.remoteJid;
  const dir = await mkdtemp(path.join(tmpdir(), 'fig-'));
  try {
    const buffer = await downloadMediaMessage(alvo, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
    const entrada = path.join(dir, 'entrada.mp4');
    await writeFile(entrada, buffer);
    await gerarFigurinha(sock, jid, entrada, dir, msg, segundos);
  } catch (e) {
    console.error('Erro ao processar:', e);
    await sock.sendMessage(jid, { text: 'Deu erro: ' + e.message }, { quoted: msg });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------- comando secreto ----------

async function comandoSecreto(sock, msg, textoOriginal) {
  const jid = msg.key.remoteJid;
  const resto = textoOriginal.slice(COMANDO_SECRETO.length).trim();
  const n = parseFloat(resto);
  const segundos = Number.isFinite(n) ? limitar(n, SEGUNDOS_ADMIN_MAX) : SEGUNDOS_PADRAO;

  const alvo = acharVideo(msg);
  if (!alvo) {
    await sock.sendMessage(
      jid,
      {
        text:
          `🔐 Modo secreto\n\n` +
          `Mande um video com a legenda ${COMANDO_SECRETO} 8\n` +
          `ou responda a um video com ${COMANDO_SECRETO} 8\n\n` +
          `O numero e a duracao da figurinha em segundos (1 a ${SEGUNDOS_ADMIN_MAX}). ` +
          `Sem numero, uso ${SEGUNDOS_PADRAO}s.`,
      },
      { quoted: msg }
    );
    return;
  }

  await sock.sendMessage(jid, { text: `🔐 Criando figurinha de ${segundos}s... ⏳` }, { quoted: msg });
  await figurinhaDeVideoDoZap(sock, msg, alvo, segundos);
}

// ---------- fluxo principal ----------

const RE_CODIGO = /^(?:!fig\s+)?([A-Za-z0-9]{6})$/i;
const RE_SEGUNDOS = /^!fig\s+(\d{1,2})$/i;

async function processar(sock, msg) {
  const jid = msg.key.remoteJid;
  const ehGrupo = jid.endsWith('@g.us');
  const textoOriginal = textoDaMensagem(msg);
  const textoLower = textoOriginal.toLowerCase();
  const temComando = textoLower.startsWith(COMANDO);

  // 0) Comando secreto (funciona em qualquer conversa, para quem sabe a palavra)
  if (textoLower.startsWith(COMANDO_SECRETO)) {
    await comandoSecreto(sock, msg, textoOriginal);
    return;
  }

  // 1) Codigo gerado no site (no privado basta o codigo; em grupo use "!fig CODIGO")
  const m = textoOriginal.match(RE_CODIGO);
  if (m && (!ehGrupo || temComando)) {
    const codigo = m[1].toUpperCase();
    const item = buscarCodigo(codigo);

    if (item) {
      await sock.sendMessage(
        jid,
        { text: `Codigo encontrado! Criando sua figurinha de ${item.segundos}s com audio... ⏳` },
        { quoted: msg }
      );
      const dir = await mkdtemp(path.join(tmpdir(), 'fig-'));
      try {
        await gerarFigurinha(sock, jid, item.caminho, dir, msg, item.segundos);
        await consumirCodigo(codigo); // so apaga se deu tudo certo
      } catch (e) {
        console.error('Erro ao resgatar codigo:', e);
        await sock.sendMessage(jid, { text: 'Deu erro: ' + e.message + '\nO codigo continua valido, tente de novo.' }, { quoted: msg });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      return;
    }

    if (temComando) {
      await sock.sendMessage(jid, { text: 'Codigo invalido ou expirado.' }, { quoted: msg });
      return;
    }
    // no privado, 6 letras que nao sao codigo (ex.: uma palavra qualquer): ignora
  }

  // 2) Video enviado direto no WhatsApp (no privado qualquer video; em grupo so com !fig)
  if (ehGrupo && !temComando) return;

  const alvo = acharVideo(msg);
  if (!alvo) {
    if (temComando) {
      await sock.sendMessage(
        jid,
        { text: `Mande um video com a legenda ${COMANDO}, responda a um video com ${COMANDO}, ou use ${COMANDO} CODIGO (codigo do site).` },
        { quoted: msg }
      );
    }
    return;
  }

  const segundosVideo = alvo.message.videoMessage?.seconds ?? 0;
  if (segundosVideo > 30) {
    await sock.sendMessage(jid, { text: 'Video muito longo. Use ate 30 segundos.' }, { quoted: msg });
    return;
  }

  // "!fig 8" define a duracao da figurinha
  const dur = textoOriginal.match(RE_SEGUNDOS);
  const segundos = dur ? limitar(Number(dur[1]), SEGUNDOS_MAX) : SEGUNDOS_PADRAO;

  await sock.sendMessage(jid, { text: `Criando sua figurinha de ${segundos}s com audio... ⏳` }, { quoted: msg });
  await figurinhaDeVideoDoZap(sock, msg, alvo, segundos);
}

// ---------- conexao ----------

async function iniciar() {
  const { state, saveCreds } = await useMultiFileAuthState('auth');
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({ version, auth: state, logger });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('Escaneie o QR code com o WhatsApp (Aparelhos conectados):');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      estado.numeroBot = sock.user?.id?.split(':')[0]?.split('@')[0] ?? null;
      console.log('✅ Bot conectado!' + (estado.numeroBot ? ` Numero: ${estado.numeroBot}` : ''));
    }
    if (connection === 'close') {
      const codigo = lastDisconnect?.error?.output?.statusCode;
      const motivo = lastDisconnect?.error?.message || 'desconhecido';
      console.log(`Conexao fechou (codigo ${codigo}): ${motivo}`);

      if (codigo === DisconnectReason.loggedOut) {
        console.log('Sessao encerrada. Apague a pasta "auth" e rode de novo para gerar novo QR.');
        process.exit(1);
      }
      if (codigo === DisconnectReason.connectionReplaced) {
        console.log('Outro bot/WhatsApp Web esta usando esta mesma sessao. Feche os outros terminais com o bot (ou rode: taskkill /F /IM node.exe) e inicie de novo.');
        process.exit(1);
      }
      console.log('Reconectando em 5 segundos...');
      setTimeout(iniciar, 5000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      if (!msg.message) continue;
      // Mensagens do proprio numero do bot so valem para o comando secreto
      // (assim voce pode usa-lo do seu WhatsApp mesmo se o QR foi escaneado nele).
      if (msg.key.fromMe && !textoDaMensagem(msg).toLowerCase().startsWith(COMANDO_SECRETO)) continue;
      processar(sock, msg).catch((e) => console.error(e));
    }
  });
}

await iniciarWeb();
iniciar();
