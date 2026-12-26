import { expect, test } from "bun:test";
import { maskText } from "../src/mask-text.ts";
import { secretName } from "../src/sessions/secret-names.ts";

/** Put together here, so that no scanner takes this file for one that leaks. */
const word = "hunter" + "2x";

test("a secret written down in a document is hidden: in bold, in code, in a table, in a list", () => {
  for (const text of [
    `Password: \`${word}\``,
    `**Password:** ${word}`,
    `- __API key__: ${word}`,
    `**Token**: \`${word}\``,
    `API key: ${word}`,
    `Access key: ${word}`,
    `Private key: ${word}`,
    `Password prod: ${word}`,
    `| user | password |\n|---|---|\n| ana | ${word} |\n| bia | ${word} ${word} |`,
    `user | password\n--- | ---\nana | ${word}`,
    `| Field | Value |\n|---|---|\n| Password | ${word} |`,
    `| user | password (prod) |\n|---|---|\n| ana | ${word} |`,
    `[{"key":"token","value":"${word}"},{ "name": "DB_PASSWORD",\n "value": "${word}" }]`,
  ]) {
    const told = maskText(text);
    expect(told).not.toContain(word);
    expect(told).toContain("[hidden]");
  }
  const table = maskText(`| user | password |\n|---|---|\n| ana | ${word} |\n\nEnd | of it`);
  expect(table).toBe("| user | password |\n|---|---|\n| ana | [hidden] |\n\nEnd | of it");
});

test("a CSV's column of secrets is hidden, whatever parts it, and no other column", () => {
  for (const sign of [",", ";", "\t"]) {
    const row = (...cells: string[]) => cells.join(sign);
    const text = [
      row("user", "password", "city"),
      row(`"Silva${sign} Ana"`, word, "Recife"),
      row("bia", `"${word}${sign}${word}"`, "Natal"),
    ].join("\n");
    expect(maskText(text, true)).toBe(
      [
        row("user", "password", "city"),
        row(`"Silva${sign} Ana"`, "[hidden]", "Recife"),
        row("bia", "[hidden]", "Natal"),
      ].join("\n"),
    );
  }
});

test("a CSV's cell of several lines moves no column, and no character is lost", () => {
  const text = `note,password\n"one\ntwo, three",${word}\n"x"y,"${word}"z\n`;
  expect(maskText(text, true)).toBe('note,password\n"one\ntwo, three",[hidden]\n"x"y,[hidden]\n');
});

test("a CSV whose first cell is empty hides its own column of secrets", () => {
  expect(maskText(`,user,password\n0,ana,${word}\n`, true)).toBe(
    ",user,password\n0,ana,[hidden]\n",
  );
  expect(maskText(`password,user\n${word},ana`, true)).toBe("password,user\n[hidden],ana");
});

test("a document with nothing to hide stays as it is", () => {
  const text = [
    "# Report",
    "**Status:** done. The screen for a new password works, and `token` is a word.",
    "| name | total |",
    "|---|---|",
    "| a \\| b | 10 |",
    "| apiKey | string | Where it is kept |",
    '{"key":"color","value":"blue"}',
  ].join("\n");
  expect(maskText(text)).toBe(text);
  expect(maskText("name,total\na,1\n", true)).toBe("name,total\na,1\n");
});

test("abuse case: a text made to be slow is read in little time", () => {
  for (const piece of [
    "token,",
    "token|",
    "a",
    "a ",
    "**a",
    "password: ",
    "a: ",
    "-",
    "|-",
    '"key":"a"',
    '","',
  ]) {
    const text = `password,b\n${piece.repeat(Math.ceil((512 * 1024) / piece.length))}x`;
    for (const csv of [false, true]) {
      const from = performance.now();
      maskText(text, csv);
      expect(performance.now() - from).toBeLessThan(5000);
    }
  }
}, 60_000);

test("a secret under a Portuguese name is hidden, however it is written down", () => {
  for (const text of [
    `Senha: ${word}`,
    `senha = ${word}`,
    `**Senha:** ${word}`,
    `Senha: \`${word}\``,
    `Senha do banco: ${word}`,
    `**Senha do banco:** ${word}`,
    `Senha para o painel de produção: ${word}`,
    `SENHA_DO_BANCO=${word}`,
    `{"senha":"${word}"}`,
    `Senha do Wi-Fi: ${word}`,
    `**Senha do usuário:** ${word}`,
    `Senha do usuário: ${word}`.normalize("NFD"),
    `Senha do banco (produção): ${word}`,
    `Senha (produção): ${word}`,
    `Chave da API: ${word}`,
    `**Chave da API:** ${word}`,
    `chave_da_api=${word}`,
    `chaveDaApi: "${word}"`,
    `Senha atual: ${word}`,
    `Senha temporária: ${word}`,
    `Token de acesso: ${word}`,
    `Token do GitHub: ${word}`,
    `**Senha do usuário:** ${word}`.normalize("NFD"),
    `Segredo: ${word}`,
    `Chave de API: ${word}`,
    `**Chave de API**: ${word}`,
    `chave_api=${word}`,
    `Chave secreta: ${word}`,
    `CHAVE SECRETA: ${word}`,
    `Credencial: ${word}`,
    `Credenciais de acesso: ${word}`,
    `| usuário | senha |\n|---|---|\n| ana | ${word} |`,
    `| Senha do Wi-Fi | ${word} |`.replace(/^/, "| Campo | Valor |\n|---|---|\n"),
  ]) {
    const told = maskText(text);
    expect(told).not.toContain(word);
    expect(told).toContain("[hidden]");
  }
  expect(maskText(`usuário;senha\nana;${word}`, true)).toBe("usuário;senha\nana;[hidden]");
});

test("Portuguese text that only speaks of secrets stays as it is", () => {
  for (const text of [
    "A senha expira em 30 dias.",
    "A senha é obrigatória e a chave de API fica no cofre.",
    "Senha: obrigatória",
    "Senha atual: digite a sua",
    "Regras da senha: mínimo de 8 caracteres",
    "Troca da senha do sistema: é feita no portal",
    "fix: corrige a senha do login: agora valida",
    "Alterar senha do usuário no sistema: tela pronta",
    "Política para a senha do sistema: deve ter 8 caracteres",
    `Chave de acesso: ${"35241234567890".repeat(4).slice(0, 44)}`,
    "Troque a senha do banco a cada 90 dias: é a regra da casa.",
    "O segredo do sucesso é a rotina.",
    "Ela desenha: linhas, curvas e cores.",
    "Resenha: um bom livro sobre viagens.",
    "Palavras-chave: vendas, clientes, metas",
    "Chave: valor",
    "senha_expira_em: 30",
    "tamanho mínimo da senha: 8",
    "| campo | tipo |\n|---|---|\n| nome | texto |",
    "| Etapa | Descrição | Prazo |\n|---|---|---|\n| Senha | Trocar no primeiro acesso | hoje |",
  ])
    expect(maskText(text)).toBe(text);
});

test("a project's folder about passwords is no folder of secrets, in Portuguese as in English", () => {
  for (const folder of ["senha", "password"])
    expect(secretName(`/w/${folder}/index.php`)).toBe(false);
  expect(secretName("/w/senha/senhas.txt")).toBe(true);
});
