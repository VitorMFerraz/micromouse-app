# Micromouse App — PWA

Primeira versão da interface web instalável para o Micromouse com ESP32-S3. O projeto é independente do firmware e consome o protocolo WebSocket já existente no firmware `Micromouse_ESP32S3_N16R8_wifi_dual_fix_status.ino`.

## O que já está conectado ao protocolo atual

- Conexão com `ws://IP_DO_ESP32/ws`.
- Solicitação inicial de estado pelo comando `__sync`.
- Interpretação dos pacotes de telemetria completos e rápidos (`fast`).
- Mapa do labirinto: paredes, células visitadas, valores Flood Fill, rota, alvo e posição/orientação do robô.
- Preparar (`ready`) e parada (`power`).
- Estratégias `s1` a `s5`.
- Alternância de modo, planejador, IMU, odometria ToF, aproximação de parede, retorno e buzzer.
- Salvar/carregar mapa, reescanear I²C, calibrar/inverter giroscópio, inverter motores e testes de bancada já existentes.
- Diagnóstico, leituras ToF, BMI160, PWM, calibração completa e exportação CSV.
- Cache da interface por Service Worker para abrir a estrutura do app sem internet.

## Limitações intencionais desta primeira versão

1. **Joystick/controle manual contínuo:** o firmware atual não tem um comando de movimento contínuo. A tela apresenta essa área como planejada, sem enviar comandos fictícios. Para habilitá-la, será necessário adicionar modo manual no firmware com watchdog, timeout de comando e parada ao soltar o botão.
2. **Acesso remoto:** esta versão usa conexão direta na rede local. Não inclui MQTT, broker, autenticação de usuários ou controle pela internet.
3. **OTA:** não altera nem atualiza o firmware do ESP32.
4. **Segurança:** o WebSocket atual não autentica usuários. Use em uma rede confiável; não publique nem encaminhe a porta 80 do ESP32 diretamente para a internet.

## Executar no computador com VS Code

1. Extraia a pasta do projeto.
2. Abra a pasta `micromouse-app-pwa` no VS Code.
3. Inicie um servidor local. Uma opção sem extensão é abrir o terminal nessa pasta e executar:

   ```bash
   python -m http.server 8080
   ```

4. Abra `http://localhost:8080` no navegador.
5. Digite o IP residencial do ESP32 (por exemplo, `192.168.0.105`) e toque em **Conectar**.
6. O computador e o ESP32 devem estar conectados à mesma rede local.

> Em desenvolvimento, `localhost` é tratado como origem segura pelos navegadores. Para instalar a PWA em um telefone Android, publique os arquivos em uma hospedagem HTTPS (por exemplo, GitHub Pages) e abra o endereço HTTPS no Chrome.

## Instalação no Android

1. Publique esta pasta em uma hospedagem estática com HTTPS.
2. Abra a URL HTTPS no Chrome do Android.
3. Conecte o telefone ao mesmo Wi-Fi do ESP32.
4. Informe o IP residencial do ESP32 no campo de conexão e toque em **Conectar**.
5. Caso o Chrome solicite permissão para acessar a rede local, autorize.
6. Use o menu do Chrome ou o botão de instalação quando ele estiver disponível para adicionar o Micromouse à tela inicial.

A disponibilidade da permissão de acesso à rede local pode variar conforme navegador e versão. O firmware atual oferece `ws://` sem TLS; uma implantação HTTPS precisa que o navegador permita explicitamente a conexão à rede local. Se o navegador bloquear a ligação, a solução de produção será disponibilizar um endpoint seguro `wss://` ou um gateway local HTTPS/WSS.

## Compatibilidade do protocolo

A calibração é enviada exatamente na ordem aceita pelo `sscanf` do firmware:

```text
cal:tam,ax,ay,kp,vb,vs,vc,mc,te,td,ge,gd,g1,ct,cl,ll,lf,pf,di,ky,kg,a9,pc,paf,prf,pmg,cell,pma,ppa,pxa
```

Os comandos são enviados como texto simples, sem JSON, como já faz o dashboard embarcado. A interface não reinterpreta nem replica a lógica de navegação: o ESP32 continua responsável por motores, sensores, segurança e algoritmos.

## Estrutura

```text
micromouse-app-pwa/
├── index.html
├── styles.css
├── app.js
├── manifest.webmanifest
├── sw.js
├── README.md
└── icons/
    ├── icon-192.png
    ├── icon-512.png
    └── icon-maskable-512.png
```