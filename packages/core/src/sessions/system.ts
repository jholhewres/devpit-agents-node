import { lstatSync } from "node:fs";
import { type Opening, RIGHTS } from "./seal.ts";

/** The system's programs and what they need to start. */
export const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32", "/opt", "/nix/store"];
const SYSTEM_FILES = [
  ..."ld.so.cache ld.so.conf ld.so.conf.d passwd group nsswitch.conf localtime timezone".split(" "),
  ..."locale.conf locale.alias alternatives mime.types magic os-release inputrc".split(" "),
  // Node reads OpenSSL's settings as it starts, and stops when it may not; no key is in them.
  ..."ssl/openssl.cnf pki/tls/openssl.cnf".split(" "),
].map((name) => `/etc/${name}`);
const FACTS = ["cpuinfo", "meminfo", "stat", "version", "loadavg", "uptime", "filesystems"].map(
  (name) => `/proc/${name}`,
);
const DEVICES = ["/dev/null", "/dev/zero", "/dev/full"];
const RANDOM = ["/dev/random", "/dev/urandom"];

/** What any program needs of the system to start, as it is on this computer. */
export function systemOpenings(): Opening[] {
  const there = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  const isFile = (path: string) => !lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
  return [
    ...SYSTEM.filter(there).map((path) => ({ path, rights: RIGHTS.tree })),
    ...SYSTEM_FILES.filter(there).map((path) => ({
      path,
      rights: isFile(path) ? RIGHTS.read : RIGHTS.tree,
    })),
    ...[...FACTS, ...RANDOM].map((path) => ({ path, rights: RIGHTS.read })),
    ...DEVICES.map((path) => ({ path, rights: RIGHTS.file })),
  ];
}
