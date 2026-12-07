# Bot de figurinhas COM áudio + site de upload

Você sobe um vídeo no site, recebe um **código de 6 caracteres** e envia esse código ao bot
no WhatsApp. O bot responde com a figurinha com som (o áudio do vídeo).

## Requisitos

- Node.js 20 ou mais novo
- ffmpeg e ffprobe no PATH (`winget install ffmpeg`, depois abrir um terminal novo)

## Como rodar

```bash
npm install
npm start
```

1. Escaneie o QR code (WhatsApp > Aparelhos conectados).
2. Abra o site em `http://localhost:3000` (o terminal também mostra o endereço da rede, para
   abrir pelo celular no mesmo Wi-Fi).

## Como usar

1. No site, escolha o vídeo (com áudio, até 50 MB) e clique em **Gerar código**.
2. Envie o código ao bot no WhatsApp. No privado, basta o código. Em grupo, escreva
   `!fig CODIGO`.
3. O bot manda a figurinha com som.

O código vale 24 horas e é de uso único (só é apagado depois que a figurinha foi enviada).
O bot também continua aceitando vídeos enviados direto no WhatsApp.

## Ajustes

- `index.js` (topo): `COMANDO`, `MAX_SEGUNDOS`, `NOME_PACOTE`, `AUTOR`.
- `web.js` (topo): `PORTA`, `VALIDADE_MS`, `MAX_MB`, `MAX_UPLOADS_POR_HORA`.

## Observações

- Para o site ficar acessível pela internet (fora da sua rede), é preciso hospedar o programa
  em um servidor (VPS) ou expor a porta com um túnel. Sem isso, só funciona na sua rede.
- Quem recebe precisa ter o recurso de figurinha com som liberado no WhatsApp.
- O WhatsApp Web não toca o áudio das figurinhas; teste no celular.
- Bibliotecas não oficiais (Baileys) podem causar banimento do número. Use um número secundário.
"# sitefig" 
"# sitefig" 
