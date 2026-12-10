# Micromouse App — PWA

Aplicativo web instalável para acompanhar e controlar o Micromouse com ESP32-S3 N16R8. A interface é hospedada em HTTPS (GitHub Pages) e comunica-se diretamente com o robô pela rede Wi-Fi local.

## Recursos

- Painel de estado, posição, orientação, exploração e tempo de execução.
- Visualização do labirinto, paredes, células visitadas e rota calculada.
- Telemetria dos três sensores ToF, BMI160, yaw, velocidade angular e PWM dos motores.
- Comandos de preparação, parada, seleção de estratégias, ajustes e calibração.
- Joystick virtual com mistura diferencial dos motores e controle de velocidade.
- Autenticação do WebSocket com chave do firmware e atualizador OTA local.
- Registro experimental com identificação do ensaio, estratégia, repetição, operador, labirinto, bateria, versão do firmware e condições.
- Amostragem temporal de telemetria, estatísticas descritivas, comparação entre estratégias e exportação CSV/JSON.
- Instalação como PWA no Android e cache básico para abertura offline.

## Fluxo de um experimento

1. Conecte e autentique o ESP32.
2. Selecione a estratégia e configure o modo no painel de controle.
3. Abra Histórico & análise e preencha os metadados. Versão do firmware e tensão da bateria são campos manuais, pois não são atualmente fornecidos pela telemetria identificada da PWA.
4. Pressione Iniciar registro. Esse botão inicia a coleta; ele não prepara nem movimenta o robô.
5. Execute o teste normalmente. A PWA coleta amostras com intervalo mínimo de 500 ms enquanto recebe telemetria.
6. Pressione Finalizar registro depois do teste. Se a telemetria reportar a transição de RUNNING para IDLE, o registro é finalizado automaticamente.
7. Exporte o CSV para análise tabular e o JSON para guardar metadados, calibração e estados inicial/final do mapa.

## Dados registrados

Cada amostra inclui timestamp local/ISO, tempo desde o início do registro, estado, posição, orientação, tamanho do labirinto, destino configurado, células exploradas/desconhecidas, tempo reportado pelo firmware, movimentos, três distâncias ToF e estados de validade, estado da IMU, yaw, taxa angular Z, PWM dos motores, estratégia, modo, opções de navegação, tamanho da rota e diagnóstico reportado.

Os metadados incluem identificador da sessão, nome do ensaio, operador, repetição, identificação do labirinto, tensão da bateria (manual), versão do firmware (manual), versão da PWA, estratégia, modo, objetivo e cópia dos parâmetros de calibração disponíveis.

## Interpretação científica e limitações

- O tempo RUNNING da comparação é uma estimativa calculada pela integração dos intervalos de amostragem em que o estado anterior era RUNNING. Não é um cronômetro independente nem substitui uma medição dedicada.
- Posições, movimentos e células exploradas são valores reportados pelo firmware. A PWA não calcula distância física percorrida, pois não recebe medição independente de deslocamento/encoders nesta interface.
- Não existe contador explícito de colisões nos campos de telemetria identificados; o campo de erros registra apenas o contador e a mensagem de diagnóstico disponibilizados pelo firmware. Não interprete isso como número de colisões.
- Destino alcançado só é marcado quando o registro observou RUNNING e a posição final coincide com o destino configurado na telemetria. Outros casos ficam como não iniciados, interrompidos ou sem confirmação.
- As estatísticas por estratégia apresentam média e desvio-padrão amostral entre sessões finalizadas. Sessões interrompidas não entram na comparação. Para comparação científica, execute repetições sob condições equivalentes e registre labirinto, bateria, parâmetros e condições.
- A coleta acontece no navegador enquanto a PWA recebe telemetria. Se a conexão cair, a aba for encerrada ou o armazenamento for apagado, pode haver perda de dados. Exporte cada ensaio após finalizá-lo.

## Armazenamento

O histórico é salvo localmente no navegador/PWA utilizado. Não há sincronização na nuvem nem gravação na Flash do ESP32. O limite atual é de 12 sessões e 2.000 amostras por sessão. Ao atingir o limite, o aplicativo bloqueia novos registros em vez de apagar sessões antigas silenciosamente. Use Backup geral CSV + JSON para exportar o conjunto completo e, depois de verificar os arquivos, limpe o histórico para liberar espaço. Sessões anteriores a este módulo permanecem identificadas como legadas e não entram na comparação experimental. Exporte os dados após cada bloco de ensaios e mantenha cópias externas.

## Conexão e segurança

1. Grave no ESP32-S3 o firmware compatível com esta PWA e mantenha o robô na mesma rede Wi-Fi do celular.
2. No Monitor Serial a 115200 baud, localize a chave de autenticação PWA/OTA gerada pelo firmware.
3. Abra a URL HTTPS do GitHub Pages, informe o IP atribuído pelo roteador e a chave hexadecimal de 32 caracteres.
4. Autorize acesso à rede local quando solicitado. O IP deve ser digitado dentro da PWA; acessar diretamente a raiz do IP do ESP32 abre outra interface.

- Não publique nem compartilhe a chave de autenticação.
- A PWA e o ESP32 devem estar na mesma rede local; não exponha o ESP32 à internet por encaminhamento de portas.
- O joystick é PWM diferencial em malha aberta. Use baixa velocidade e mantenha a área livre.
- O firmware deve aplicar watchdog e limite de tempo ao controle manual.

## Estrutura

index.html · styles.css · app.js · manifest.webmanifest · sw.js · README.md · icons/icon.svg
