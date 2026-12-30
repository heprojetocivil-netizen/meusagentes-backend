CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  apelido TEXT NOT NULL,
  apelido_lower TEXT NOT NULL UNIQUE,
  senha_hash TEXT NOT NULL,
  email TEXT,
  status TEXT NOT NULL DEFAULT 'pendente',   -- pendente | ativo | bloqueado
  codigo TEXT UNIQUE,                        -- código de afiliado (só depois de pago)
  referrer_id INTEGER,
  pix TEXT,
  tel_fim TEXT,                              -- só os 4 últimos dígitos do celular (número do sorteio)
  ip TEXT,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
  ativado_em TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY,
  mp_payment_id TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL,
  valor NUMERIC(10,2) NOT NULL,
  status TEXT NOT NULL,                      -- aprovado | estornado
  ref_codigo TEXT,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
  estornado_em TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS ledger (          -- extrato de MA Coins (1 coin = R$ 1)
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  delta INTEGER NOT NULL,
  tipo TEXT NOT NULL,                        -- bonus | indicacao | saque | estorno | ajuste
  payment_id INTEGER,
  motivo TEXT,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
  liberado_em TIMESTAMPTZ NOT NULL DEFAULT now()   -- a partir daqui a coin pode ser sacada
);
CREATE TABLE IF NOT EXISTS saques (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  coins INTEGER NOT NULL,
  pix TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente',   -- pendente | pago | recusado
  motivo TEXT,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
  pago_em TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS chamados (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  categoria TEXT NOT NULL,
  texto TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'aberto',     -- aberto | respondido
  resposta TEXT,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
  respondido_em TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS visitas (
  id SERIAL PRIMARY KEY,
  codigo TEXT NOT NULL,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS avisos (
  id SERIAL PRIMARY KEY,
  texto TEXT NOT NULL,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS logs (
  id SERIAL PRIMARY KEY,
  quem TEXT NOT NULL,
  acao TEXT NOT NULL,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS tel_fim TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS quiz TEXT;  -- perfil do quiz (JSON) para aparecer em qualquer aparelho
ALTER TABLE users ADD COLUMN IF NOT EXISTS plano TEXT NOT NULL DEFAULT 'completo';  -- basico (R$ 7) | completo (R$ 19,90)

ALTER TABLE chamados ADD COLUMN IF NOT EXISTS por_ia BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_musica BOOLEAN DEFAULT false;  -- bônus de músicas (oferta de tempo limitado)

CREATE TABLE IF NOT EXISTS comentarios(id SERIAL PRIMARY KEY, user_id INT, apelido TEXT, texto TEXT, foto TEXT, status TEXT NOT NULL DEFAULT 'pendente', criado TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS eventos(id SERIAL PRIMARY KEY, sid TEXT NOT NULL, etapa TEXT NOT NULL, criado TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS eventos_criado_idx ON eventos(criado);
CREATE TABLE IF NOT EXISTS super_pedidos(id SERIAL PRIMARY KEY, nome TEXT NOT NULL, email TEXT NOT NULL, token TEXT UNIQUE NOT NULL, status TEXT NOT NULL DEFAULT 'pendente', mp_ref TEXT, valor NUMERIC(10,2), email_enviado BOOLEAN DEFAULT false, criado TIMESTAMPTZ NOT NULL DEFAULT now(), pago_em TIMESTAMPTZ);
ALTER TABLE super_pedidos ADD COLUMN IF NOT EXISTS senha_hash TEXT;
ALTER TABLE super_pedidos ADD COLUMN IF NOT EXISTS usuario TEXT;
