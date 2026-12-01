// NF-FORNERIA-ADM · emit-nfse
//
// Integração REAL com a Focus NFe (não simulada) — ver seção 8 do MD e
// TODO.md → "Inventário de dados fixos/fictícios". Roda como Edge Function
// (Deno) porque o token da Focus NFe não pode ser exposto no browser: essa
// função lê o token de `nf_forneria.emitter_credentials` usando a
// service_role (bypassa RLS), nunca a anon key.
//
// Referência da API usada aqui (consultada em 2026-08-27):
// https://doc.focusnfe.com.br/reference/emitir_nfse
// https://doc.focusnfe.com.br/reference/consultar_nfse
// https://doc.focusnfe.com.br/reference/autenticacao
// https://doc.focusnfe.com.br/reference/ambiente
//
// IMPORTANTE — o que esta função NÃO resolve sozinha:
// - Dados fiscais do TOMADOR (a unidade franqueada): CNPJ/CPF + endereço com
//   código do município (IBGE) precisam vir de algum cadastro. Hoje
//   `src/data/franquias.json`/`pendingEmissions.ts` não têm isso — a função
//   valida e retorna erro 400 claro se faltar, em vez de inventar dado
//   fiscal (nunca fabricar CNPJ/endereço falso numa chamada real de API).
// - `item_lista_servico`/`iss_retido`/`inscricao_municipal`/`codigo_municipio`
//   do prestador precisam estar preenchidos em `emitters`/`emitter_mapping`
//   (colunas criadas na migration 0003) — confirmar com o contador antes de
//   preencher de verdade (mesma ressalva da seção 3 do MD).
// - Deploy no self-hosted: depende de como o Edge Runtime está montado no
//   seu stack (Coolify) — normalmente é um volume apontando pra esta pasta
//   dentro do container `supabase/edge-runtime`. Ajuste conforme seu
//   docker-compose; isto aqui é só o código da função.
//
// Variáveis de ambiente esperadas (configurar como secret da função, nunca
// como VITE_*): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (injetadas
// automaticamente pelo runtime do Supabase na maioria dos setups).

import { createClient } from 'jsr:@supabase/supabase-js@2'

type Ambiente = 'homologacao' | 'producao'

interface EmitirBody {
  action?: 'emitir' | 'consultar' | 'cancelar' | 'baixar_pdf' | 'valor'
  fallbackUrl?: string // só em 'baixar_pdf': URL do DANFSe já guardada (validada contra domínios da Focus)
  justificativa?: string // obrigatória em 'cancelar' (Focus exige 15+ caracteres)
  emitterId: string
  ambiente: Ambiente
  ref: string
  tomador?: {
    cnpj?: string
    cpf?: string
    razaoSocial: string
    email?: string
    endereco: {
      logradouro: string
      numero: string
      bairro: string
      codigoMunicipio: string // IBGE, 7 dígitos
      uf: string
      cep: string
    }
  }
  servico?: {
    valor: number
    discriminacao: string
    itemListaServico?: string // sobrescreve o de emitter_mapping se vier
    codigoTributarioMunicipio?: string // idem, sobrescreve o de emitter_mapping se vier
    percentualTotalTributos?: number // teste: bloco trib exigido pelo Ambiente Nacional
    issRetido?: boolean
  }
}

const FOCUS_BASE_URL: Record<Ambiente, string> = {
  homologacao: 'https://homologacao.focusnfe.com.br',
  producao: 'https://api.focusnfe.com.br',
}

function basicAuthHeader(token: string): string {
  return 'Basic ' + btoa(`${token}:`)
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

// `new Date().toISOString()` sempre devolve UTC ("Z") — como o Brasil está
// 3h atrás (sem horário de verão desde 2019), a Focus NFe rejeita isso como
// "data de emissão no futuro" (erro E0008). Mandamos o mesmo instante, só
// que expresso no offset de Brasília, que é o que a DPS/Ambiente Nacional
// espera.
function nowInBrasiliaIso(): string {
  const spTime = new Date(Date.now() - 3 * 60 * 60 * 1000)
  return spTime.toISOString().replace('Z', '-03:00')
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed', message: 'Use POST.' }, 405)
  }

  // Esta função dispara emissão fiscal real (produção) — nunca pode ficar
  // chamável sem autenticação. Mesmo padrão do upload-certificado: valida o
  // usuário logado via Auth e confirma que ele é admin/superadmin da mesma
  // organização do emissor antes de prosseguir.
  const callerAuthHeader = req.headers.get('Authorization')
  if (!callerAuthHeader) return jsonResponse({ error: 'unauthorized' }, 401)

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: 'server_misconfigured', message: 'SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY não configuradas na função.' }, 500)
  }

  const userResp = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { Authorization: callerAuthHeader, apikey: serviceRoleKey },
  })
  if (!userResp.ok) return jsonResponse({ error: 'unauthorized' }, 401)
  const authUser = (await userResp.json()) as { id?: string }
  if (!authUser.id) return jsonResponse({ error: 'unauthorized' }, 401)

  let body: EmitirBody
  try {
    body = await req.json()
  } catch {
    return jsonResponse({ error: 'invalid_json' }, 400)
  }

  const { emitterId, ambiente, ref } = body
  if (!emitterId || !ambiente || !ref) {
    return jsonResponse({ error: 'missing_fields', message: 'emitterId, ambiente e ref são obrigatórios.' }, 400)
  }
  if (ambiente !== 'homologacao' && ambiente !== 'producao') {
    return jsonResponse({ error: 'invalid_ambiente', message: 'ambiente deve ser "homologacao" ou "producao".' }, 400)
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, { db: { schema: 'nf_forneria' } })

  const { data: profile } = await supabase.from('profiles').select('role, organization_id').eq('id', authUser.id).single()
  if (!profile) return jsonResponse({ error: 'forbidden' }, 403)

  const { data: emitter, error: emitterError } = await supabase
    .from('emitters')
    .select('id, organization_id, razao_social, cnpj, inscricao_municipal, codigo_municipio, optante_simples_nacional, regime_especial_tributacao')
    .eq('id', emitterId)
    .single()
  if (emitterError || !emitter) {
    return jsonResponse({ error: 'emitter_not_found', message: emitterError?.message ?? 'Emissor não encontrado.' }, 404)
  }

  const isSuper = profile.role === 'superadmin'
  if (!isSuper && profile.role !== 'admin') return jsonResponse({ error: 'forbidden' }, 403)
  if (!isSuper && profile.organization_id !== emitter.organization_id) return jsonResponse({ error: 'forbidden' }, 403)
  if (!emitter.inscricao_municipal || !emitter.codigo_municipio) {
    return jsonResponse(
      {
        error: 'emitter_missing_fiscal_data',
        message: `Emissor "${emitter.razao_social}" sem inscrição municipal e/ou código do município cadastrado (nf_forneria.emitters).`,
      },
      400,
    )
  }

  const { data: credential, error: credentialError } = await supabase
    .from('emitter_credentials')
    .select('token')
    .eq('emitter_id', emitterId)
    .eq('ambiente', ambiente)
    .single()
  if (credentialError || !credential) {
    return jsonResponse(
      { error: 'credential_not_found', message: `Nenhum token de ${ambiente} cadastrado para este emissor.` },
      404,
    )
  }

  const baseUrl = FOCUS_BASE_URL[ambiente]
  const authHeader = basicAuthHeader(credential.token)

  // ---- modo "consultar": só checa o status de uma emissão já feita ----
  if (body.action === 'consultar') {
    const result = await consultarNfse(baseUrl, authHeader, ref)
    return jsonResponse(result)
  }

  // ---- modo "valor": descobre o valor com que a nota foi REALMENTE emitida ----
  // Lê da consulta (se a Focus trouxer) ou do XML da nota (<vServ>/<vLiq>).
  // Serve pra conferir notas antigas contra o valor atual do faturamento.
  if (body.action === 'valor') {
    const nota = await consultarNfse(baseUrl, authHeader, ref)
    if (nota?.status !== 'autorizado') {
      return jsonResponse({ status: nota?.status ?? 'desconhecido', valor: null, numero: nota?.numero ?? null })
    }
    let valor: number | null = null
    let fonte = ''
    for (const k of ['valor_servico', 'valor_servicos', 'valor_total', 'valor_liquido']) {
      const n = Number(nota?.[k])
      if (nota?.[k] !== undefined && nota?.[k] !== null && Number.isFinite(n)) {
        valor = n
        fonte = `consulta.${k}`
        break
      }
    }
    if (valor === null) {
      const rawPath: string | undefined = nota?.caminho_xml_nota_fiscal
      if (rawPath) {
        try {
          const xmlUrl = rawPath.startsWith('http') ? rawPath : `${baseUrl}${rawPath.startsWith('/') ? '' : '/'}${rawPath}`
          const u = new URL(xmlUrl)
          if (u.protocol === 'https:' && (u.hostname.endsWith('focusnfe.com.br') || u.hostname.endsWith('amazonaws.com'))) {
            const xmlResp = await fetch(xmlUrl)
            if (xmlResp.ok) {
              const xml = await xmlResp.text()
              const m = xml.match(/<vServ>([\d.,]+)<\/vServ>/) ?? xml.match(/<vLiq>([\d.,]+)<\/vLiq>/)
              if (m) {
                valor = Number(m[1].replace(',', '.'))
                fonte = 'xml'
              }
            }
          }
        } catch (_) { /* cai no retorno sem valor abaixo */ }
      }
    }
    return jsonResponse({
      status: nota.status,
      numero: nota.numero ?? null,
      valor: valor !== null && Number.isFinite(valor) ? valor : null,
      fonte,
      // pra diagnóstico quando não achou o valor: só os NOMES dos campos
      campos: valor === null ? Object.keys(nota ?? {}) : undefined,
    })
  }

  // ---- modo "baixar_pdf": busca o DANFSe no servidor e devolve em base64 ----
  // (o navegador não consegue baixar o PDF direto da Focus por CORS; a URL
  // vem da própria resposta da Focus pra essa ref, nunca do cliente.)
  if (body.action === 'baixar_pdf') {
    const nota = await consultarNfse(baseUrl, authHeader, ref)
    let pdfUrl: string | undefined = nota?.url_danfse
    // Se a consulta não trouxe a URL (ou a consulta falhou, ex: limite de
    // requisições), usa a que o sistema já guardou — só se for https e de
    // domínio da Focus/S3, pra função não virar proxy aberto.
    if (!pdfUrl && body.fallbackUrl) {
      try {
        const u = new URL(body.fallbackUrl)
        if (u.protocol === 'https:' && (u.hostname.endsWith('focusnfe.com.br') || u.hostname.endsWith('amazonaws.com'))) {
          pdfUrl = body.fallbackUrl
        }
      } catch (_) { /* URL inválida: cai no erro abaixo */ }
    }
    if (!pdfUrl || !pdfUrl.startsWith('https://')) {
      return jsonResponse(
        {
          error: 'pdf_indisponivel',
          message: `Sem URL de PDF (status Focus: ${nota?.status ?? 'sem status'}${nota?.mensagem ? ' — ' + nota.mensagem : ''}).`,
        },
        404,
      )
    }
    const pdfResp = await fetch(pdfUrl)
    if (!pdfResp.ok) {
      return jsonResponse({ error: 'pdf_fetch_failed', message: `Falha ao baixar o PDF (HTTP ${pdfResp.status}).` }, 502)
    }
    const bytes = new Uint8Array(await pdfResp.arrayBuffer())
    let binary = ''
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return jsonResponse({ numero: nota.numero ?? null, pdf_base64: btoa(binary) })
  }

  // ---- modo "cancelar": cancela NFS-e já autorizada (DELETE na Focus) ----
  if (body.action === 'cancelar') {
    const justificativa = body.justificativa?.trim() ?? ''
    if (justificativa.length < 15) {
      return jsonResponse({ error: 'invalid_justificativa', message: 'A justificativa precisa ter pelo menos 15 caracteres.' }, 400)
    }
    const cancelResp = await fetch(`${baseUrl}/v2/nfsen/${encodeURIComponent(ref)}`, {
      method: 'DELETE',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ justificativa }),
    })
    const cancelBody = await cancelResp.json().catch(() => null)
    if (!cancelResp.ok) {
      return jsonResponse({ error: 'focus_nfe_error', status: cancelResp.status, body: cancelBody }, 502)
    }
    // cancelamento também é assíncrono — espera um pouco pelo status final
    let finalCancel = cancelBody
    for (let attempt = 0; attempt < 5; attempt++) {
      if (finalCancel?.status === 'cancelado' || finalCancel?.status === 'erro_cancelamento') break
      await new Promise((resolve) => setTimeout(resolve, 2000))
      finalCancel = await consultarNfse(baseUrl, authHeader, ref)
    }
    return jsonResponse(finalCancel)
  }

  // ---- modo "emitir" (default) ----
  const { tomador, servico } = body
  if (!tomador || (!tomador.cnpj && !tomador.cpf) || !tomador.razaoSocial || !tomador.endereco) {
    return jsonResponse(
      {
        error: 'missing_tomador',
        message:
          'tomador (cnpj ou cpf, razaoSocial, endereco com codigoMunicipio) é obrigatório — dado fiscal da unidade franqueada ainda não está cadastrado em lugar nenhum do app (ver comentário no topo desta função).',
      },
      400,
    )
  }
  if (!servico || !servico.valor || !servico.discriminacao) {
    return jsonResponse({ error: 'missing_servico', message: 'servico.valor e servico.discriminacao são obrigatórios.' }, 400)
  }

  const itemListaServico = servico.itemListaServico
  if (!itemListaServico) {
    return jsonResponse(
      { error: 'missing_item_lista_servico', message: 'Código de serviço (LC 116/2003) não informado nem cadastrado em emitter_mapping.' },
      400,
    )
  }

  // Payload do DPS Nacional (doc.focusnfe.com.br/reference/enviar_dps_nacional),
  // endpoint /v2/nfsen. Campos planos, diferentes do legado /v2/nfse.
  // Regra do Simples: codigo_opcao_simples_nacional 1 = não optante,
  // 3 = ME/EPP Simples (2 = MEI, que não usamos).
  // Inscrição municipal do prestador é suprimida — o Rio não tem IM cadastrada
  // no emissor nacional (E0120).
  const isSimples = emitter.optante_simples_nacional
  const payload = {
    data_emissao: nowInBrasiliaIso(),
    data_competencia: nowInBrasiliaIso().slice(0, 10),
    codigo_municipio_emissora: Number(emitter.codigo_municipio),
    cnpj_prestador: emitter.cnpj.replace(/\D/g, ''),
    codigo_opcao_simples_nacional: isSimples ? 3 : 1,
    ...(isSimples ? { regime_tributario_simples_nacional: 1 } : {}),
    regime_especial_tributacao: Number(emitter.regime_especial_tributacao ?? 0),
    ...(tomador.cnpj
      ? { cnpj_tomador: tomador.cnpj.replace(/\D/g, '') }
      : { cpf_tomador: tomador.cpf!.replace(/\D/g, '') }),
    razao_social_tomador: tomador.razaoSocial,
    ...(tomador.email ? { email_tomador: tomador.email } : {}),
    codigo_municipio_tomador: Number(tomador.endereco.codigoMunicipio),
    cep_tomador: tomador.endereco.cep.replace(/\D/g, ''),
    logradouro_tomador: tomador.endereco.logradouro,
    numero_tomador: tomador.endereco.numero,
    bairro_tomador: tomador.endereco.bairro,
    codigo_municipio_prestacao: Number(emitter.codigo_municipio),
    codigo_tributacao_nacional_iss: itemListaServico,
    ...(servico.codigoTributarioMunicipio ? { codigo_tributacao_municipal_iss: servico.codigoTributarioMunicipio } : {}),
    descricao_servico: servico.discriminacao,
    valor_servico: servico.valor,
    tributacao_iss: 1,
    tipo_retencao_iss: servico.issRetido ? 2 : 1,
    percentual_total_tributos_federais: '0.00',
    percentual_total_tributos_estaduais: '0.00',
    percentual_total_tributos_municipais: '0.00',
    situacao_tributaria_pis_cofins: isSimples ? '08' : '01',
  }

  const emitResp = await fetch(`${baseUrl}/v2/nfsen?ref=${encodeURIComponent(ref)}`, {
    method: 'POST',
    headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const emitBody = await emitResp.json().catch(() => null)

  if (!emitResp.ok) {
    return jsonResponse({ error: 'focus_nfe_error', status: emitResp.status, body: emitBody }, 502)
  }

  // Emissão é assíncrona (status inicial normalmente "processando_autorizacao").
  // Faz um curto polling aqui pra tentar devolver o resultado final já nesta
  // chamada; se não resolver a tempo, devolve "processando" — o cliente pode
  // chamar de novo com { action: "consultar", ref } depois.
  let final = emitBody
  for (let attempt = 0; attempt < 5; attempt++) {
    if (final?.status && final.status !== 'processando_autorizacao') break
    await new Promise((resolve) => setTimeout(resolve, 2000))
    final = await consultarNfse(baseUrl, authHeader, ref)
  }

  return jsonResponse(final, 201)
})

async function consultarNfse(baseUrl: string, authHeader: string, ref: string) {
  const resp = await fetch(`${baseUrl}/v2/nfsen/${encodeURIComponent(ref)}`, {
    headers: { Authorization: authHeader },
  })
  const body = await resp.json().catch(() => null)
  return body ?? { status: 'erro_consulta', http_status: resp.status }
}
