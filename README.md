# Elo CRM — versão local-first

Esta versão mantém a interface atual do Elo, mas muda o fluxo de dados para que o vendedor trabalhe sem esperar o Google Sheets. Listas, contatos, fila do discador, histórico, agenda, relatórios, conquistas e configurações são gravados no **IndexedDB do próprio aparelho**, usando Dexie.js. O Google Apps Script recebe somente lotes assíncronos para alimentar a planilha do vendedor e, opcionalmente, a planilha master.

## Arquivos da entrega

| Caminho | Função |
|---|---|
| `index.html` | Telas atuais do PWA, com login individual e status de sincronização. |
| `css/style.css` | Identidade visual atual e indicador de sincronização. |
| `js/db.js` | Schema IndexedDB/Dexie.js e operações locais. |
| `js/api.js` | Login, sessão, transporte mínimo e motor de sincronização em lote. |
| `js/app.js` | Navegação e operações do vendedor usando somente o banco local. |
| `Code.gs` | Backend Apps Script com login, hash de senha e endpoint `syncBatch`. |
| `service-worker.js` | Cache do app shell para uso offline após o primeiro carregamento. |
| `manifest.json` e `icons/` | Instalação como PWA e ícones fornecidos. |

## Configurar uma planilha para um vendedor

Cada vendedor deve ter uma **planilha própria** e uma implantação própria deste Apps Script. Na planilha do vendedor, abra **Extensões > Apps Script**, substitua o conteúdo de `Code.gs` pelo arquivo desta entrega e salve. O valor `MASTER_SHEET_ID` pode permanecer como `COLE_AQUI_O_ID_DA_PLANILHA_MASTER` se você não quiser uma cópia master; nesse caso, os dados continuarão sendo gravados na planilha individual do vendedor. Se quiser a cópia master, substitua o valor pelo ID da planilha master.

Em **Implantar > Nova implantação**, selecione **App da Web**, escolha **Executar como: Eu** e **Quem tem acesso: Qualquer pessoa**. Copie a URL que termina em `/exec`. Se a implantação atual já usa essa URL, publique uma nova versão por **Gerenciar implantações > Editar > Nova versão**, preservando o mesmo endereço quando o Google oferecer essa opção.

Ao abrir o aplicativo, escolha **Primeiro acesso nesta planilha**. Informe a URL `/exec`, o nome do vendedor, o login e uma senha com pelo menos seis caracteres. O primeiro cadastro cria a aba `Usuarios`. A senha não é salva no navegador nem em texto puro na planilha: o Apps Script grava somente um hash. Depois do cadastro, a sessão é mantida no aparelho por um token temporário.

## Como os dados são sincronizados

A operação é local e imediata. Ao importar uma lista ou registrar uma ligação, o app grava primeiro no IndexedDB e já atualiza o discador, a agenda e os relatórios. A sincronização ocorre quando há conexão, quando o app volta a ficar visível, ao retornar a internet, ao abrir o app e em intervalos de aproximadamente trinta segundos enquanto o app permanece aberto. O botão **sincronizar** também força uma tentativa manual.

O endpoint recebe `lists`, `contacts`, `history` e operações pendentes no mesmo JSON. Registros possuem UUID estável, portanto o mesmo lote pode ser reenviado sem criar cópias. Listas e contatos são atualizados pelo UUID; quando duas versões chegam fora de ordem, a versão com `updatedAt` mais recente prevalece. O histórico é acrescentado pelo UUID da ligação, evitando duplicação. Se a conexão cair, os dados permanecem no IndexedDB e o trabalho continua normalmente.

## Planilhas geradas

O backend cria automaticamente as abas `Usuarios`, `Config`, `Listas`, `Contatos` e `Historico`. Se `MASTER_SHEET_ID` estiver configurado, também alimenta a aba `Registros` na planilha master. A implantação não cria painel web separado do gestor nesta entrega; o Google Sheets permanece como painel e depósito dos dados enviados pelo vendedor.

## Publicação no GitHub Pages

Substitua no repositório os arquivos mantendo a estrutura `index.html`, `css/`, `js/`, `manifest.json`, `service-worker.js` e `icons/`. Depois publique a branch usada pelo GitHub Pages. Na primeira abertura, use a URL do Apps Script no formulário de login. Como Dexie.js e SheetJS são carregados por CDN na primeira abertura, o primeiro acesso precisa de internet; depois que o service worker concluir o cache do app shell, as operações do vendedor funcionam offline.

## Teste recomendado

Primeiro, abra o app com internet e cadastre o vendedor. Em seguida, importe uma lista pequena, desligue a conexão, avance alguns contatos e registre uma ligação. A tela deve continuar respondendo imediatamente. Ao restaurar a conexão, o indicador deve sair de “Aguardando conexão” e mostrar “Tudo sincronizado”. Por fim, confira a aba `Contatos`, a aba `Historico` e, caso configurada, a aba `Registros` da planilha master.

## Observações de segurança e escopo

As credenciais são separadas por implantação/planilha. Esta entrega permite um vendedor ativo por planilha, que corresponde ao modelo definido para que cada vendedor tenha seu próprio arquivo. O token de sessão expira no servidor; se isso ocorrer, basta entrar novamente. O navegador utilizado como fonte local deve ser o mesmo aparelho do vendedor, pois o IndexedDB não é compartilhado entre aparelhos.
