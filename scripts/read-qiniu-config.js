import fs from "node:fs";
import path from "node:path";

const QINIU_CONFIG_KEY = "QINIU-CONFIG";

function readJsonConfig(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`配置文件不存在: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function normalizeConfig(raw = {}) {
  const accessKey = raw.accessKey || raw.AccessKey || raw.QINIU_ACCESS_KEY;
  const secretKey = raw.secretKey || raw.SecretKey || raw.QINIU_SECRET_KEY;
  const bucket = raw.bucket || raw.Bucket || raw.QINIU_BUCKET;
  const zone = raw.zone || raw.Zone || raw.QINIU_ZONE || "z0";
  const domain = (raw.domain || raw.Domain || raw.QINIU_DOMAIN || "").replace(/\/$/, "");
  const refreshDomains = Array.isArray(raw.refreshDomains)
    ? raw.refreshDomains.map((item) => String(item).replace(/\/$/, "")).filter(Boolean)
    : [];

  if (raw.refreshDomain) {
    refreshDomains.push(String(raw.refreshDomain).replace(/\/$/, ""));
  }

  if (!accessKey) {
    throw new Error("缺少 accessKey（环境变量 QINIU_ACCESS_KEY 或配置文件）");
  }
  if (!secretKey) {
    throw new Error("缺少 secretKey（环境变量 QINIU_SECRET_KEY 或配置文件）");
  }
  if (!bucket) {
    throw new Error("缺少 bucket（环境变量 QINIU_BUCKET 或配置文件）");
  }

  return {
    accessKey,
    secretKey,
    bucket,
    zone,
    domain,
    refreshDomains: [...new Set(refreshDomains)],
  };
}

function readQiniuConfigFromSnippet() {
  const configPath =
    process.env.DEPLOY_CONFIG_PATH ||
    path.join(process.env.HOME, ".config/8-forge-ai/deploy.json");

  if (!fs.existsSync(configPath)) {
    return null;
  }

  const snippets = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const entry = snippets.find((item) => item.article_name === QINIU_CONFIG_KEY);
  if (!entry?.article_content) {
    return null;
  }

  return normalizeConfig(JSON.parse(entry.article_content));
}

function readQiniuConfig(options = {}) {
  if (options.configPath) {
    return normalizeConfig(readJsonConfig(options.configPath));
  }

  const envAccessKey = process.env.QINIU_ACCESS_KEY;
  const envSecretKey = process.env.QINIU_SECRET_KEY;
  const envBucket = process.env.QINIU_BUCKET;

  if (envAccessKey && envSecretKey && envBucket) {
    return normalizeConfig({
      accessKey: envAccessKey,
      secretKey: envSecretKey,
      bucket: envBucket,
      zone: process.env.QINIU_ZONE,
      domain: process.env.QINIU_DOMAIN,
    });
  }

  const fromSnippet = readQiniuConfigFromSnippet();
  if (fromSnippet) {
    return fromSnippet;
  }

  throw new Error(
    [
      "未找到七牛云配置，请任选一种方式：",
      "  1. 环境变量 QINIU_ACCESS_KEY / QINIU_SECRET_KEY / QINIU_BUCKET",
      `  2. ~/.config/8-forge-ai/deploy.json 中 article_name=${QINIU_CONFIG_KEY} 的 JSON`,
      "  3. --config /path/to/qiniu.json",
    ].join("\n")
  );
}

export {
  QINIU_CONFIG_KEY,
  readQiniuConfig,
};
