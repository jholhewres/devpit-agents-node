import { expect, test } from "bun:test";
import { mcpProfile } from "@devpit/protocol";

// glibc loads iconv modules from GCONV_PATH; OpenSSL loads engines and providers named by these.
const hostile: Record<string, string> = {
  GCONV_PATH: "/tmp/devflow-item4-h3",
  OPENSSL_CONF: "/tmp/devflow-item4-h3/openssl.cnf",
  OPENSSL_MODULES: "/tmp/devflow-item4-h3",
};

test("item4-h3: a profile env cannot point a program's library loader at another folder", () => {
  const accepted = Object.entries(hostile).filter(
    ([key, value]) =>
      mcpProfile.safeParse({
        servers: [{ name: "x", transport: "stdio", command: "npx", env: { [key]: value } }],
      }).success,
  );
  expect(accepted.length, "devflow-hole item4-h3: library-loading env accepted").toBe(0);
});
