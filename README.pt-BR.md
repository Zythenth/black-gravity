![Logo animada do Black Gravity](assets/brand/logo.svg)

🌍 [English](README.md) / Português

[![Licença MIT](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FZythenth%2Fblack-gravity%2Fmain%2Fpackage.json&query=%24.license&label=License)](LICENSE) [![Versão mínima do Node.js](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FZythenth%2Fblack-gravity%2Fmain%2Fpackage.json&query=%24.engines.node&label=Node.js)](package.json) [![CI](https://github.com/Zythenth/black-gravity/actions/workflows/ci.yml/badge.svg)](https://github.com/Zythenth/black-gravity/actions/workflows/ci.yml)

# Black Gravity

Black Gravity é um servidor MCP local que delega tarefas de programação ao Google Antigravity pelo CLI oficial `agy`. Ele oferece ao Codex ferramentas para iniciar tarefas em cópias isoladas do projeto, acompanhar o andamento e revisar os resultados antes de aplicar mudanças. Black Gravity é independente do Google e da OpenAI.

## Instalação

Use um só método de registro por harness para não duplicar ferramentas. Os comandos rodam na raiz do repositório. Um harness é **Suportado** quando o próprio comando dele registrou o build deste repositório e o listou, sem chamar modelo, ou quando o mantenedor confirmou o funcionamento com a configuração mostrada. O restante fica como **Não verificado**.

| Harness | Estado | O que foi conferido |
|---|---|---|
| Plugin do Codex | Suportado | Listado por `codex plugin list` e `codex mcp list` (Codex CLI 0.163.0, Windows) |
| Codex, somente MCP | Suportado | Listado por `codex mcp list` (mesma versão) |
| Claude Code, somente MCP | Suportado | Exibido como Connected por `claude mcp list` (Claude Code 2.1.319, Windows) |
| Plugin do Claude Code com skill | Planejado | Ainda não disponível |
| Claude Desktop | Suportado | Confirmado pelo mantenedor com a configuração abaixo |
| OpenCode | Suportado | Confirmado pelo mantenedor com a configuração abaixo |
| agy | Não verificado | `agy mcp list` existe, mas o agy não documenta como isolar a configuração |
| Outros clientes MCP (stdio) | Parcial | O servidor respondeu `initialize` e `tools/list` com 50 ferramentas; nenhum outro cliente foi testado |
| Comandos para Linux | Suportado | Listado por `codex mcp list` (Codex CLI 0.171.0) e exibido como Connected por `claude mcp list` (Claude Code 2.1.326, executado pelo caminho absoluto), Ubuntu 26.04 |
| Comandos para macOS | Não verificado | Sem máquina de teste |

### Plugin do Codex

**Suportado.** Execute os comandos com o CLI do Codex e abra uma nova conversa.

```powershell
codex plugin marketplace add Zythenth/black-gravity
codex plugin add black-gravity@black-gravity
```

### Codex, somente MCP

**Suportado.**

```powershell
$server = (Resolve-Path .\plugin\server.mjs).Path
codex mcp add black-gravity -- node $server
codex mcp list
```

### Claude Code, somente MCP

**Suportado.**

```powershell
$server = (Resolve-Path .\plugin\server.mjs).Path
claude mcp add --scope user black-gravity -- node $server
claude mcp list
```

### Plugin do Claude Code com skill

**Planejado.** Ainda não há plugin para o Claude Code. Use o registro somente MCP acima.

### Claude Desktop

**Suportado.** Adicione o servidor a `claude_desktop_config.json` com o caminho absoluto de `plugin/server.mjs` e reinicie o aplicativo. O arquivo fica em `%APPDATA%\Claude` no Windows e em `~/Library/Application Support/Claude` no macOS; **Settings > Developer > Edit Config** o abre.

```json
{
  "mcpServers": {
    "black-gravity": {
      "command": "node",
      "args": ["<absolute path to plugin/server.mjs>"]
    }
  }
}
```

### OpenCode

**Suportado.** Adicione o servidor em `mcp` no `opencode.json`, na raiz do projeto ou em `~/.config/opencode/opencode.json` para todos os projetos, com o caminho absoluto de `plugin/server.mjs`, e reinicie o OpenCode.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "black-gravity": {
      "type": "local",
      "command": ["node", "<absolute path to plugin/server.mjs>"],
      "enabled": true
    }
  }
}
```

### agy

**Não verificado.**

```powershell
$server = (Resolve-Path .\plugin\server.mjs).Path
agy mcp add black-gravity -- node $server
agy mcp list
```

### Outros clientes MCP

**Parcial.** Só o lado do servidor foi conferido. Inicie `node <absolute path to plugin/server.mjs>` como servidor stdio. O processo reserva o stdout para o JSON-RPC.

### Linux e macOS

**Suportado no Linux** nas linhas do Codex e do Claude Code, conferidas no Ubuntu 26.04 por um usuário sem root; a linha do agy não foi verificada. **Não verificado no macOS.** Estes comandos são os mesmos registros, sem a sintaxe do PowerShell. Se `claude` não estiver no `PATH`, execute o CLI do Claude Code pelo caminho absoluto, como na conferência.

```bash
server="$PWD/plugin/server.mjs"
codex mcp add black-gravity -- node "$server"
codex mcp list
claude mcp add --scope user black-gravity -- node "$server"
claude mcp list
agy mcp add black-gravity -- node "$server"
```

### Espaço em disco

Antes de despachar ou retomar uma tarefa, iniciar testes, copiar o workspace ou preparar o OpenCode, a ponte verifica o espaço livre. Ela exige a estimativa da operação mais uma margem de 10 GB (`BRIDGE_MIN_FREE_BYTES`). A recusa informa os bytes disponíveis, a margem e a estimativa. Veja [configuração e recuperação](documentation/configuration-and-security.md#storage-and-recovery).

### OpenCode como executor delegado de escrita

O OpenCode 2.4.3 pode remover worktrees Git com a permissão de edição de arquivos. O bridge nega edições na raiz da worktree. Os dois modos de execução e a consulta ao catálogo exigem Linux com Bubblewrap funcional e namespaces de usuário sem privilégios. O OpenCode verifica o sandbox isolado diretamente, sem exigir a sonda de rede compartilhada do executor de testes. Windows e macOS recusam a execução delegada do OpenCode até que exista contenção adequada. O `agy` continua disponível quando a contenção do OpenCode não está disponível.

O bridge usa uma configuração privada com regras fixas para ferramentas de arquivo, sem servidores MCP ou plugins do projeto ou da configuração global. As conexões de conta armazenadas pelo próprio OpenCode podem ser reutilizadas. Um provedor definido apenas na configuração global do OpenCode do usuário não está disponível para escrita delegada. O modelo informado explicitamente, salvo ou herdado de uma retomada precisa constar no catálogo executado sob contenção (`models --standalone`) antes que a tarefa seja aceita (`MODEL_NOT_AVAILABLE` se estiver ausente).

Mantenha o projeto, o estado do bridge e os dados nativos em diretórios separados. O diretório de dados nativo `opencode` e seus arquivos SQLite devem pertencer ao usuário atual, sem permissão de escrita para o grupo ou outros usuários. Os arquivos devem ser regulares, sem aliases nem links adicionais. Os dois modos usam um diretório pessoal privado e um banco criado a partir do esquema nativo, com apenas os registros de autenticação e migração. As sessões ficam no banco privado da linhagem até o descarte. O Bubblewrap exclui o diretório global nos dois modos e monta a cópia somente para leitura em tarefas de leitura. Alterações de credenciais não são gravadas de volta no armazenamento nativo.

- `OPENCODE_WRITE_UNCONTAINED`: plataforma sem suporte, Bubblewrap indisponível ou caminhos com sobreposição ou alias inseguros. Use um ambiente Linux compatível ou separe os caminhos afetados, conforme indicado.
- `OPENCODE_READ_ONLY_UNCONTAINED`: a execução de leitura ou a consulta ao catálogo foi recusada porque o Bubblewrap funcional não está disponível.
- `OPENCODE_WRITE_RUNTIME_UNAVAILABLE`: não foi possível preparar o diretório privado ou o banco nativo. Verifique os requisitos de montagem e a localização, o proprietário e o tipo dos arquivos do banco de dados. `OPENCODE_NATIVE_DATA_UNSAFE_MODE` indica permissão de escrita para o grupo ou outros usuários; verifique o proprietário e o grupo antes de aplicar a alteração de permissões sugerida.
- `OPENCODE_CONFIG_REFUSED`: o bridge não conseguiu verificar se a configuração efetiva exclui servidores MCP e plugins herdados. `OPENCODE_WRITE_RUNTIME_CLEANUP_FAILED` significa que o bridge não conseguiu remover o armazenamento privado do OpenCode.
- `OPENCODE_LEGACY_DATA`: a sessão é anterior aos bancos privados por linhagem. Inicie uma nova tarefa; a cópia antiga ainda pode ser descartada.
- `OPENCODE_COPY_DAMAGED`: a cópia danificada não pode ser visualizada, integrada nem reutilizada. A retenção pode removê-la após `COPY_RETENTION_HOURS`; `black_gravity_discard` também permite removê-la manualmente. A limpeza de processos não confirmada ainda pode impedir a remoção.
- `openCodeCredentialCheck` informa `unchanged`, `changed` com as contagens e os rótulos originais de contas disponíveis, ou `unavailable` quando não foi possível verificar a comparação. Os rótulos são limitados e filtrados; uma conexão nova sem conta original não pode ser identificada, e registros legados de contas podem não ter um provedor associado. As conexões afetadas podem exigir um novo login fora da tarefa.

### Executor de testes Linux Bubblewrap (`linux-bwrap`)

Quando `BRIDGE_TEST_EXECUTOR` não está definido no Linux, `black_gravity_test` usa `linux-bwrap` se um binário confiável passar na sonda dos namespaces básicos. Permanece em `agy` se o binário estiver de fato ausente ou se a sonda básica falhar de forma conclusiva. O teste é recusado se não for possível verificar o binário, a origem da montagem ou o inventário de caminhos excluídos. O bridge verifica a identidade dos diretórios além de seus nomes e retém evidências conflitantes sobre montagens até reiniciar. Para selecionar `agy` explicitamente, use `BRIDGE_TEST_EXECUTOR=agy`.

O prazo dos testes nativos inclui o preparo. Para uma tarefa do `agy` cujo processo fechou no prazo, a limpeza não gera `timeout`: a tarefa pode terminar cerca de 16 segundos depois do prazo enquanto confirma a limpeza. Se a confirmação falhar, o motivo aparece em `process.cleanup` e, quando a prévia for bloqueada, na mensagem de `PROCESS_CLEANUP_UNVERIFIED`.

Um teste com rede desativada também exige um namespace de rede funcional. Uma falha específica de rede retorna `LINUX_NETWORK_NAMESPACE_BLOCKED`. Uma falha do namespace de usuário durante essa sonda tem diagnóstico próprio. Nenhuma delas muda o executor para `agy` nem compartilha a rede do host. Só os testes que solicitarem acesso à rede dentro dos limites da política podem usar a rede compartilhada.

Use o pacote da distribuição se ele fornecer uma versão funcional do Bubblewrap. Consultar a versão ou `--help` não basta para confirmar o suporte e a origem da montagem ou o isolamento de rede. Uma origem de armazenamento não verificável, como em layouts overlay, ou um executável com múltiplos hard links pode ser recusado mesmo com o Bubblewrap instalado. Consulte `black_gravity_health.testExecutor` para ver o executor selecionado e o motivo.

```bash
sudo apt install bubblewrap    # Debian / Ubuntu
sudo dnf install bubblewrap    # Fedora / RHEL
sudo pacman -S bubblewrap      # Arch Linux
```

Depois confira, sem root, se o Bubblewrap consegue criar um user namespace:

```bash
bwrap --unshare-user --ro-bind / / true && echo ok
```

Se aparecer `ok`, pule o próximo passo. Essa verificação cobre apenas namespaces de usuário; não confirma a origem das montagens nem a rede privada. No servidor Ubuntu 26.04.1 verificado, o pacote `apparmor` traz e carrega um perfil `bwrap` (`/etc/apparmor.d/bwrap-userns-restrict`) que permite user namespaces e confina os processos iniciados pelo `bwrap`. Não adicione o perfil abaixo onde um perfil assim estiver carregado: `apparmor_parser -r` substitui qualquer perfil carregado com o mesmo nome, seja qual for o nome do arquivo.

Onde o AppArmor restringe namespaces de usuário sem privilégios e não há um perfil adequado carregado, um administrador pode conceder `userns` especificamente a `/usr/bin/bwrap`. Este perfil usa `flags=(unconfined)`, portanto não adiciona confinamento do AppArmor ao `bwrap` nem aos seus processos filhos. A política de namespaces de usuário do sistema permanece em vigor:

```bash
sudo tee /etc/apparmor.d/bwrap >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,

  include if exists <local/bwrap>
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

As montagens, o filtro seccomp, as verificações de FIFO, as recusas e o modelo de ameaça do executor estão descritos em [Executor de testes Linux Bubblewrap](documentation/linux-executor.md).

### Compilar a partir do código-fonte

```powershell
git clone https://github.com/Zythenth/black-gravity.git
cd black-gravity
npm.cmd ci
npm.cmd run build:plugin
```

Os exemplos em PowerShell usam `npm.cmd`. Em outras plataformas, use `npm`. Consulte [instalação e migração](documentation/setup.md) para registrar apenas o servidor MCP, usar tarballs locais ou atualizar. O pacote anterior `antigravity-mcp-bridge`, publicado no npm, usa ferramentas `antigravity_*`. Consulte [as versões disponíveis](documentation/setup.md#available-versions) para ver os nomes do Black Gravity. Para Windows LPAC, consulte [a configuração do Node portátil](documentation/windows-runtime.md#portable-node-runtime).

## Primeiro uso

Em uma nova conversa no Codex, experimente:

> Use `$black-gravity` para inspecionar os arquivos selecionados e relatar os achados em modo somente leitura.

A skill orienta a escolha do modelo, o acompanhamento e a revisão. Para usar somente o servidor MCP, chame `black_gravity_health` para conferir o CLI, o perfil de ferramentas e o modo de aprovação. Depois, chame `black_gravity_list_models` antes de escolher um modelo. Consulte [gerenciamento de tarefas](documentation/task-management.md) e [revisão e integração](documentation/review-and-integration.md).

`black_gravity_tasks` lista até 20 tarefas recentes por padrão; passe `page.nextCursor` como `cursor` para continuar. As novas tarefas de teste herdam evidências resumidas. Antes de criá-las, atualize todos os servidores que compartilham o diretório de estado. Consulte a [listagem de tarefas](documentation/tools.md#task-listing) e as [evidências de teste no estado compartilhado](documentation/task-management.md#test-evidence-in-shared-state).

Tarefas gerenciadas do `agy` podem criar e reutilizar um projeto mesmo quando o app Antigravity tem registros de outros projetos com nomes no formato `dono/repo`. Esses nomes não podem ser selecionados por `BRIDGE_AGY_PROJECTS`, mas os registros ainda entram nas verificações de conflito de ID e pasta. O bridge lê o registro sem alterá-lo e nunca recorre ao projeto padrão. Consulte a [configuração de projetos do Antigravity](documentation/configuration-and-security.md#register-an-antigravity-project-for-a-repository).

## Requisitos

- Node.js 24 ou mais recente, com npm. Consulte os [requisitos de runtime](documentation/windows-runtime.md) e o [diagnóstico do executor](documentation/windows-runtime.md#windows-lpac-backend-unavailable) do Windows LPAC.
- Git 2.32 ou mais recente em uma entrada absoluta do `PATH`.
- [CLI oficial do Antigravity](https://www.antigravity.google/docs/cli/install/) no `PATH` ou configurado com `AGY_PATH` absoluto, com a autenticação concluída no próprio `agy`.

O Black Gravity [desativa as atualizações automáticas](https://antigravity.google/docs/cli/troubleshooting/) apenas para os processos `agy` que ele inicia. Para atualizar a CLI fora do bridge, abra `agy` diretamente no terminal ou execute `agy update`.

## Permissões do host

`black-gravity permissions` imprime regras para revisar e incorporar à configuração do host. Na cópia do código-fonte:

```powershell
node plugin/server.mjs permissions --host claude-code
node plugin/server.mjs permissions --host codex
```

A aprovação do host e o `BRIDGE_APPROVAL_MODE` do bridge se aplicam de forma independente. O modo padrão `auto` aplica patches verificados sem formulário de confirmação do bridge. Defina `BRIDGE_APPROVAL_MODE=ask` para exigir esse formulário. Consulte [permissões do host](documentation/configuration-and-security.md#host-permissions) para ver as predefinições, onde configurar as regras e o limite da verificação das aprovações por ferramenta no Codex.

## Links

- [Instalação e migração](documentation/setup.md)
- [Node portátil no Windows](documentation/windows-runtime.md)
- [Gerenciamento de tarefas](documentation/task-management.md)
- [Grupos de tarefas, workflows e controles por especialista](documentation/groups.md)
- [Perfis e catálogo de ferramentas](documentation/tools.md)
- [Revisão, integração e testes](documentation/review-and-integration.md)
- [Configuração, isolamento e segurança](documentation/configuration-and-security.md)
- [Histórico de versões](CHANGELOG.md) · [Licença MIT](LICENSE) · [Política de segurança](SECURITY.md) · [Política de privacidade](PRIVACY.md) · [Avisos de dependências](THIRD_PARTY_NOTICES.md)
