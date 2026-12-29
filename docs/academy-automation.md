# ARYNQO Academy: publicação internacional

## Fluxo

O calendário prevê um artigo de quatro em quatro dias às 09:00 UTC (`academy_automation_settings.interval_days`). A tarefa `/api/cron/generate-academy-post` consulta a base de dados de dez em dez minutos durante as horas das 09, 13, 17 e 22 UTC. Se a primeira verificação falhar, uma das seguintes pode recuperar a data em falta. A reserva é atómica: só avança um tema e a próxima data conta a partir do dia da recuperação. As verificações intermédias não consomem pedidos de IA. Se a primeira tentativa automática falhar por causa da extensão do original português e ainda não houver rascunho, a próxima verificação pode repetir o pedido pelo menos cinco minutos após o início da primeira tentativa. Esta exceção aplica-se uma única vez por tema e não se aplica a pré-visualizações nem a regenerações. Nas outras falhas, a repetição automática só pode começar a partir das 09:00 UTC do dia seguinte.

Um tema origina seis versões (pt, en, fr, es, de, it), com um slug comum e os prefixos de idioma existentes. O Português continua sem prefixo. O original, as versões, a utilização e a execução são guardados separadamente. Os artigos anteriores e o seu editor são preservados.

A automação começa **pausada**. A migração `academy_calendar_recovery` acrescenta 24 temas aos 24 iniciais. Os temas introduzidos pelo administrador têm prioridade. Cada tema só é usado uma vez.

Quando restam menos de 12 temas, o mesmo pedido que gera o original português pede também três sugestões. Depois de validar e guardar o original, o servidor aceita até dois títulos novos, sem ultrapassar os 12 em espera. Cada título herda as fontes, a categoria e o público do tema de origem. Uma falha ao guardar sugestões não impede a tradução. As pré-visualizações e as regenerações não acrescentam temas.

O painel avisa quando restam três temas ou menos. Se chegar a data de geração sem temas disponíveis, o cron devolve HTTP 503 e regista `academy_calendar_empty`. O administrador pode acrescentar um tema com fontes no calendário e aguardar a próxima verificação.

1. Reivindicar uma execução numa transação, com lease de dez minutos e exclusão de concorrência.
2. Reservar seis pedidos no limite mensal, também em tentativas que falhem. Não reembolsar reservas após timeout, porque não é possível saber se o fornecedor processou o pedido.
3. Ler até duas fontes oficiais, com limites de tamanho, tempo e hosts. Redirecionamentos não são seguidos.
4. Gerar o original português e traduzir para os restantes idiomas, com concorrência máxima de dois pedidos e sem retries implícitos do SDK. O fornecedor recebe um JSON Schema estrito, com os mesmos limites de caracteres da validação (título 160, resumo 600, título SEO 100, descrição SEO 200); o servidor calcula o tempo de leitura a partir do texto, sem depender de um campo gerado pela IA.
5. Validar campos, estrutura, extensão, indícios de idioma errado, repetição e conteúdo que exige revisão. HTML e links externos inesperados bloqueiam a geração. Citações, datas e percentagens ficam em rascunho para revisão editorial, sem publicação automática. Guardar cada versão numa transação; contabilizar tokens também em respostas rejeitadas.
6. Concluir sempre em revisão, após seis versões completas, e avisar os administradores por email. A publicação exige aprovação humana, registando o administrador e a data. A aprovação publica o artigo e regista os emails para as contas ativas na mesma transação.

As verificações estruturais, as heurísticas de idioma e a instrução ao modelo **não certificam a exatidão dos factos nem a qualidade de tradução**. Não há pesquisa automática de notícias/tendências, certificação jurídica, imagem gerada ou atribuição a um autor humano fictício. Fontes e datas de consulta ficam visíveis. Não se enviam dados de candidatos ou empresas à IA neste fluxo.

## Configuração de produção

No projeto Vercel da ARYNQO, verificar:

- `OPENAI_API_KEY` e `SUPABASE_SERVICE_ROLE_KEY`: exclusivamente servidor.
- `NEXT_PUBLIC_SUPABASE_URL` e `NEXT_PUBLIC_SUPABASE_ANON_KEY`: configuração pública existente.
- `CRON_SECRET`: segredo aleatório forte, só em Production. O Vercel envia `Authorization: Bearer <CRON_SECRET>`. Não colocar o valor em código, URLs, logs ou chat.
- Aplicar as migrações da Academy por ordem, até `academy_original_retry` inclusive, antes de publicar este código.
- Fazer novo deployment após alterar variáveis; variáveis alteradas não atualizam deployments anteriores.
- Confirmar que a função Node suporta `maxDuration=300` no projeto/plano utilizado. A disponibilidade e os limites reais devem ser verificados em produção.

No admin → Academy, o topo do painel mostra o estado da última geração e dá acesso ao artigo que aguarda aprovação. O painel atualiza-se quando o separador volta a estar visível e a cada minuto (15 segundos durante a geração). A atualização automática fica suspensa enquanto houver definições por guardar ou uma operação em curso.

1. Gerar seis rascunhos para validação e aguardar o email de revisão.
2. Abrir «Ler versão» no histórico, ou selecionar o artigo na lista e usar «Ler e rever versões». Confirmar o texto completo, fontes, idioma e metadados de cada versão. O link do email abre diretamente esta leitura para artigos multilingues.
3. Publicar após revisão se forem adequadas.
4. Ativar calendário; definir limite mensal. A publicação automática está bloqueada na base de dados. O valor inicial é 300 pedidos. A migração `academy_four_day_schedule` aumenta o limite existente para pelo menos 300 e preserva os pedidos já reservados. A interface distingue alterações por guardar do limite aplicado e só permite gerar após guardar. O calendário mostra datas previstas para os temas ativos, pela mesma ordem usada pela geração. Este limite é de pedidos, **não um orçamento em euros**. Os custos dependem dos tokens e preços do fornecedor. O editor antigo tem o seu limite de utilização separado.
5. Confirmar uma execução efetiva do cron e as seis páginas públicas.

Pausar o calendário impede novas execuções automáticas e faz uma execução já iniciada terminar em revisão, sem publicação. A repetição automática está limitada a três tentativas por tema. Depois de corrigir a causa, o admin pode usar «Repetir versões em falta», mesmo após esse limite. Só uma repetição explícita com o ID da execução permite ultrapassar as três tentativas; gerar uma pré-visualização não o permite. O histórico de tentativas e tokens é preservado, cada tentativa mantém a reserva de seis pedidos e o limite mensal continua obrigatório. As versões completas são reutilizadas. Leases expiradas são recuperadas na próxima chamada. Aplicar a migração `academy_manual_retry` antes de publicar esta recuperação.

## Segurança e publicação

- APIs de gestão verificam token Supabase e perfil `admin` na base de dados.
- Todas as novas tabelas têm RLS; o público lê traduções apenas de artigos publicados.
- RPC do processo são restritas a `service_role`, com `SECURITY INVOKER` e `search_path` fixo. Os triggers e a verificação privada de elegibilidade usam `SECURITY DEFINER` com acesso revogado ao público e `search_path` fixo, para consultar o estado Auth sem conceder leitura geral de `auth.users`.
- A área móvel usa a mesma leitura pública localizada. Rascunhos nunca são incluídos, mesmo quando o visitante é administrador.
- Metadados SEO usam título/descrição traduzidos; hreflang e sitemap incluem apenas versões disponíveis. Os dois artigos legados continuam traduzidos pelo catálogo existente enquanto o original corresponder ao respetivo snapshot.
- Markdown não interpreta HTML. Listas e links usam elementos semânticos. Não existe imagem de capa gerada; não são criados textos alternativos fictícios.

## Verificação

```sh
npm run test:academy
node --import tsx tests/security-api.test.ts
npx tsc --noEmit
npm run build
```

Os testes de base de dados usam PGlite isolado: permissões, rascunhos privados, claims exclusivos, publicação incompleta bloqueada, limite mensal, reutilização após falha parcial, revisão e publicação atómica. Os testes de qualidade usam fixtures, sem consumir IA. Um build com credenciais placeholder não valida a ligação ao fornecedor.

Para validar a IA em produção, confirmar primeiro a configuração e gerar um artigo com publicação automática desligada. Pode usar-se a pré-visualização no admin ou o botão Run do cron da Academy no Vercel, com o calendário ativo. Rever as seis versões e os registos antes de aprovar a publicação. Distinguir uma invocação manual pelo Vercel de uma execução disparada à hora agendada.

Os testes de geração interceptam todas as chamadas externas: verificam a gravação das seis versões sem um tempo de leitura fornecido pelo modelo e a rejeição de conteúdo inválido antes de qualquer publicação. O teste real de 2 de outubro de 2026 revelou `missing_reading_time` na resposta livre do fornecedor; o schema estrito e o cálculo no servidor corrigem essa dependência.

Na geração do original, o pedido indica seis secções desenvolvidas e uma extensão de 800 a 1100 palavras. O esquema pede pelo menos 4300 caracteres apenas em português. O servidor conta as palavras e aceita entre 600 e 1500, com um máximo de 18 000 caracteres. Um original com menos de 600 palavras não segue para tradução. Se ainda não houver original válido na tentativa seguinte, o pedido inclui instruções específicas para desenvolver os exemplos. As traduções têm limites mínimos proporcionais ao original e mantêm a sua estrutura. O tempo máximo por pedido é de 75 segundos para o original e 50 para cada tradução, dentro do limite global de 210 segundos.

Novas falhas de extensão guardam o idioma e as contagens no código `invalid_length_<idioma>_<palavras>_<caracteres>`, sem guardar a resposta rejeitada. O painel apresenta a explicação nos seis idiomas, incluindo para os códigos antigos sem contagens. Uma falha de extensão numa tradução deixa as restantes traduções prosseguir dentro dos seis pedidos já reservados; a execução só conclui quando todas as versões forem válidas. Falhas do fornecedor ou da base de dados continuam a interromper a execução. Uma repetição reutiliza todas as versões válidas já guardadas.

## Emails de aprovação e publicação

- Um rascunho simples avisa os administradores na criação. A geração multilingue avisa quando as seis versões estão prontas para revisão. O email abre a gestão da Academy; nunca aprova através de um link GET.
- A primeira aprovação envia o título, resumo e link aos titulares de contas ativas de todos os perfis, respeitando a preferência geral de email e a nova opção Academy (ativa por defeito). Usamos o endereço confirmado em Auth, não o email editável no perfil. Contas anónimas, não confirmadas, suspensas, em eliminação, banidas ou eliminadas são excluídas. A elegibilidade é novamente verificada antes de cada tentativa.
- O conteúdo usa a tradução disponível no idioma do destinatário. Sem tradução, o link abre o idioma original. Cada mensagem é individual; os destinatários não recebem os endereços dos outros utilizadores.
- `RESEND_API_KEY`, `NOTIFICATION_FROM_EMAIL` e `NEXT_PUBLIC_APP_URL` utilizam a configuração de email existente. Após gerar/aprovar, `after()` inicia um processamento limitado. `/api/cron/academy-emails` recupera os restantes envios a cada cinco minutos, protegido por `CRON_SECRET`; esta frequência exige um plano Vercel compatível.
- Eventos e destinatários têm chaves únicas. Editar, voltar a aprovar ou arquivar/restaurar não envia novamente. Os artigos publicados antes desta alteração não originam campanhas retroativas.
- Cada envio guarda o conteúdo e uma chave de idempotência estável. Leases impedem dois workers de processar a mesma linha. Erros transitórios repetem com espera crescente, até oito tentativas. Após 23 horas desde a primeira tentativa, um resultado ambíguo fica `uncertain`, sem novo envio automático fora da janela de deduplicação de 24 horas do fornecedor.
- `sent` significa aceite pelo fornecedor, não prova de entrega na caixa de entrada. O admin mostra pendentes, aceites e casos que exigem atenção (`failed`/`uncertain`). Antes de qualquer intervenção nestes últimos, consultar o fornecedor pelo ID/chave de idempotência; não apagar o histórico nem gerar uma nova chave para repetir um resultado desconhecido.
- Verificação adicional: `node --import tsx tests/academy-email.test.ts` e `node tests/academy-email-database.test.mjs`. Os testes isolam rede e base de dados; não enviam emails reais.

## Revisão privada das versões

Os artigos em revisão e as execuções falhadas aparecem expandidos no histórico. Cada idioma disponível tem um botão «Ler versão»; os idiomas em falta são identificados e não impedem a leitura dos textos já guardados. A janela permite alternar idiomas, ler o conteúdo com a mesma formatação da Academy e editar uma versão. Guardar uma edição não publica o artigo e limpa a confirmação de revisão no painel.

A lista de artigos e os links `?post=<id>` dos emails abrem a mesma janela. A leitura usa `GET /api/admin/academy-automation?post_id=<id>`, com autorização de administrador verificada antes de consultar dados e `Cache-Control: private, no-store`. A consulta por ID permite ler também artigos fora das últimas 30 execuções. Os rascunhos continuam excluídos da API e das páginas públicas. A aprovação mantém a exigência de seis versões completas e da confirmação editorial.

## Gerar novamente um artigo

«Gerar novamente» está disponível no histórico e na janela de revisão para execuções falhadas, em revisão ou publicadas. Depois da confirmação, cria um novo rascunho do mesmo tema nos seis idiomas. A geração original, os textos e o estado de publicação são preservados. «Repetir versões em falta» continua disponível para completar uma execução falhada sem refazer as traduções válidas.

A migração `academy_regenerate_draft` permite várias execuções por tema e regista `regenerated_from`. A RPC `academy_claim_regeneration` é exclusiva do servidor, usa o bloqueio e a reserva de pedidos de `academy_claim_run` e não altera a próxima data do calendário. Um identificador por pedido impede uma segunda geração após uma resposta de rede perdida. O artigo novo segue o fluxo habitual: revisão humana obrigatória e notificação de revisão apenas quando as seis versões estão completas. A geração não publica nem envia uma campanha aos utilizadores.
