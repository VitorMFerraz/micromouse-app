# Micromouse App — PWA

Aplicativo web instalável para acompanhar e controlar o Micromouse com ESP32-S3 N16R8. A interface é hospedada em HTTPS (GitHub Pages) e comunica-se diretamente com o robô pela rede Wi-Fi local.

## Recursos

- Painel de estado, posição, orientação, exploração e tempo de execução.
- Visualização do labirinto, paredes, células visitadas e rota calculada.
- Telemetria dos três sensores ToF, BMI160, yaw, velocidade angular e PWM dos motores.
- Comandos de preparação, parada, seleção de estratégias, ajustes e calibração.
- Joystick virtual com mistura diferencial dos motores e controle de velocidade.
- Autenticação do WebSocket com chave do firmware.
- Acesso ao atualizador OTA local protegido por autenticação HTTP.
- Histórico local com amostragem de telemetria, gráficos e exportação CSV.
- Instalação como PWA no Android e cache básico para abertura offline.

## Como conectar

1. Grave no ESP32-S3 o firmware compatível com esta PWA e mantenha o robô ligado na mesma rede Wi-Fi do celular.
2. Abra o Monitor Serial em 115200 baud e localize a chave de autenticação do PWA/OTA gerada pelo firmware.
3. Abra a URL HTTPS do GitHub Pages no navegador ou aplicativo instalado.
4. Informe no campo **IP do ESP32** o endereço recebido do roteador (por exemplo, `192.168.1.105`).
5. Informe a chave hexadecimal de 32 caracteres e pressione **Conectar**.
6. Autorize o acesso à rede local no navegador, caso seja solicitado.

**Importante:** o endereço do GitHub Pages abre a interface. O IP do roteador deve ser digitado dentro da interface, no campo de conexão. Acessar diretamente a raiz do IP do ESP32 abre a página servida pelo firmware, que é uma interface diferente.

## Segurança e operação

- O firmware deve aceitar o protocolo de autenticação utilizado pela PWA. Uma versão anterior do firmware, sem autenticação, não é compatível com esta interface.
- A chave de acesso é mantida em `sessionStorage` durante a sessão. Não a publique nem a compartilhe.
- O PWA e o ESP32 devem estar na mesma rede local. Esta configuração não disponibiliza o robô pela internet.
- O WebSocket e a página OTA usam conexões HTTP locais. Não configure encaminhamento de portas do roteador para expor o ESP32 à internet.
- O joystick é um controle diferencial de PWM em malha aberta. Use baixa velocidade e mantenha a área livre; para o primeiro teste, suspenda as rodas.
- O firmware aplica watchdog de comando e limite de tempo do controle manual. A proteção do firmware continua sendo a última barreira de segurança.
- O histórico é salvo apenas no armazenamento local do navegador/PWA usado e não é sincronizado entre dispositivos.

## Atualização do aplicativo

Os arquivos estáticos ficam na raiz deste repositório. Após um novo commit, o GitHub Pages publica a versão atualizada. O Service Worker utiliza uma versão de cache identificada para substituir os arquivos antigos.

## Estrutura

```text
.
├── index.html
├── styles.css
├── app.js
├── manifest.webmanifest
├── sw.js
├── README.md
└── icons/
    └── icon.svg
```
