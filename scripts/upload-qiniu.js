#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { readQiniuConfig } from "./read-qiniu-config.js";

const RESUME_THRESHOLD = 4 * 1024 * 1024;
const PROGRESS_INTERVAL_MS = 800;

function usage() {
  console.log(`用法:
  node scripts/upload-qiniu.js <本地目录> [远程前缀] [选项]

参数:
  本地目录    要上传的文件夹路径
  远程前缀    七牛对象 key 前缀，默认取目录名（如 updates/v1.11.6）

选项:
  --config <path>   指定七牛配置文件（JSON）
  --prefix <key>    远程 key 前缀（覆盖第二个参数）
  --concurrency <n> 并发上传数，默认 1（大文件建议保持 1 便于查看进度）
  --dry-run         仅列出待上传文件，不实际上传
  -h, --help        显示帮助

配置（优先级：--config > 环境变量 > dataSnippet.json 的 QINIU-CONFIG）:
  QINIU_ACCESS_KEY  七牛 AccessKey
  QINIU_SECRET_KEY  七牛 SecretKey
  QINIU_BUCKET      存储空间名称
  QINIU_ZONE        机房：z0|z1|z2|na0|as0，默认 z0
  QINIU_DOMAIN      CDN 域名（可选，用于输出访问 URL）
  refreshDomains    额外 CDN 刷新域名数组（可选，如 cdn.your-domain.com）

示例:
  node scripts/upload-qiniu.js build/update-files updates
  node scripts/upload-qiniu.js dist my-app --prefix static/my-app
  QINIU_BUCKET=my-bucket node scripts/upload-qiniu.js ./assets
`);
}

function parseArgs(argv) {
  const options = {
    localDir: "",
    prefix: "",
    configPath: "",
    concurrency: 1,
    dryRun: false,
  };

  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      usage();
      process.exit(0);
    }
    if (arg === "--config") {
      options.configPath = argv[++i] || "";
      continue;
    }
    if (arg === "--prefix") {
      options.prefix = argv[++i] || "";
      continue;
    }
    if (arg === "--concurrency") {
      options.concurrency = Number(argv[++i]) || 1;
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    positional.push(arg);
  }

  options.localDir = positional[0] || "";
  if (!options.prefix) {
    options.prefix = positional[1] || "";
  }

  return options;
}

function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatDuration(ms) {
  if (ms < 1000) {
    return `${ms}ms`;
  }
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remain = seconds % 60;
  return `${minutes}m ${remain}s`;
}

function shouldSkipFile(relativePath) {
  const name = path.basename(relativePath);
  if (name === ".DS_Store" || name === "Thumbs.db") {
    return true;
  }
  if (name.startsWith(".") && name !== ".keep") {
    return true;
  }
  return false;
}

function walkFiles(dir, baseDir = dir, files = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relativePath = path.relative(baseDir, fullPath).split(path.sep).join("/");

    if (entry.isDirectory()) {
      walkFiles(fullPath, baseDir, files);
      continue;
    }

    if (shouldSkipFile(relativePath)) {
      continue;
    }

    const size = fs.statSync(fullPath).size;
    files.push({
      localPath: fullPath,
      relativePath,
      size,
    });
  }

  return files;
}

async function loadQiniu() {
  try {
    const qiniuModule = await import("qiniu");
    return qiniuModule.default ?? qiniuModule;
  } catch (error) {
    throw new Error(
      `缺少 qiniu 依赖，请先安装：pnpm add qiniu。${error.message ? `\n${error.message}` : ""}`
    );
  }
}

function createQiniuConfig(qiniu, config) {
  const zoneMap = {
    z0: qiniu.zone.Zone_z0,
    z1: qiniu.zone.Zone_z1,
    z2: qiniu.zone.Zone_z2,
    na0: qiniu.zone.Zone_na0,
    as0: qiniu.zone.Zone_as0,
  };
  const qiniuConfig = new qiniu.conf.Config();
  qiniuConfig.zone = zoneMap[config.zone] || zoneMap.z0;
  return qiniuConfig;
}

function createMac(qiniu, config) {
  return new qiniu.auth.digest.Mac(config.accessKey, config.secretKey);
}

function createUploadToken(qiniu, mac, config, key) {
  const putPolicy = new qiniu.rs.PutPolicy({
    scope: `${config.bucket}:${key}`,
    insertOnly: 0,
  });
  return putPolicy.uploadToken(mac);
}

function deleteRemoteFile(qiniu, mac, qiniuConfig, bucket, key) {
  return new Promise((resolve) => {
    const bucketManager = new qiniu.rs.BucketManager(mac, qiniuConfig);
    bucketManager.delete(bucket, key, (_err, _body, info) => {
      const status = info?.statusCode;
      if (status === 200) {
        resolve(true);
        return;
      }
      // 612: 文件不存在，视为无需删除
      if (status === 612) {
        resolve(false);
        return;
      }
      resolve(false);
    });
  });
}

function createUploader(qiniu, config) {
  const mac = createMac(qiniu, config);
  const qiniuConfig = createQiniuConfig(qiniu, config);

  return {
    qiniu,
    mac,
    config,
    qiniuConfig,
    formUploader: new qiniu.form_up.FormUploader(qiniuConfig),
    resumeUploader: new qiniu.resume_up.ResumeUploader(qiniuConfig),
  };
}

function createProgressReporter(label, totalBytes, startAt) {
  let lastLogAt = 0;

  return (uploadBytes) => {
    const now = Date.now();
    const finished = uploadBytes >= totalBytes;
    if (!finished && now - lastLogAt < PROGRESS_INTERVAL_MS) {
      return;
    }
    lastLogAt = now;

    const percent = totalBytes
      ? Math.min(100, (uploadBytes / totalBytes) * 100).toFixed(1)
      : "100.0";
    const elapsed = formatDuration(now - startAt);
    const speed =
      uploadBytes > 0 && now > startAt
        ? formatBytes((uploadBytes / (now - startAt)) * 1000) + "/s"
        : "-";

    process.stdout.write(
      `\r${label}  ${percent}%  ${formatBytes(uploadBytes)} / ${formatBytes(totalBytes)}  速度 ${speed}  已用 ${elapsed}`
    );
  };
}

function uploadFile(uploader, task, meta) {
  const { qiniu, mac, config, qiniuConfig, formUploader, resumeUploader } = uploader;
  const { key, localPath, size } = task;
  const useResume = size > RESUME_THRESHOLD;
  const fileName = path.basename(localPath);
  const label = `[${meta.index}/${meta.total}]`;
  const startAt = Date.now();
  const fileStat = fs.statSync(localPath);

  return deleteRemoteFile(qiniu, mac, qiniuConfig, config.bucket, key).then((deleted) => {
    const action = deleted ? "覆盖上传" : "上传";
    console.log(
      `${label} 开始${action} ${fileName} (${formatBytes(size)})${useResume ? " [分片续传]" : ""}`
    );

    const uploadToken = createUploadToken(qiniu, mac, config, key);
    const reportProgress = createProgressReporter(label, size, startAt);

    return new Promise((resolve, reject) => {
      const callback = (err, body, info) => {
        if (err) {
          process.stdout.write("\n");
          reject(err);
          return;
        }
        if (info.statusCode !== 200) {
          process.stdout.write("\n");
          reject(
            new Error(
              `上传失败 ${key}: HTTP ${info.statusCode} ${JSON.stringify(body)}`
            )
          );
          return;
        }

        reportProgress(size);
        process.stdout.write("\n");
        const duration = formatDuration(Date.now() - startAt);
        console.log(`${label} 完成 ${fileName} (${duration})`);
        resolve({
          key,
          size,
          hash: body?.hash,
          durationMs: Date.now() - startAt,
          overwritten: deleted,
        });
      };

      if (useResume) {
        const resumeExtra = qiniu.resume_up.PutExtra.create(
          fileName,
          {},
          null,
          null,
          (uploadBytes) => reportProgress(uploadBytes),
          4 * 1024 * 1024,
          "v2",
          {},
          null,
          `${key}:${fileStat.mtimeMs}:${fileStat.size}`
        );
        resumeUploader.putFile(uploadToken, key, localPath, resumeExtra, callback);
        return;
      }

      reportProgress(0);
      formUploader.putFile(uploadToken, key, localPath, null, (err, body, info) => {
        if (!err && info?.statusCode === 200) {
          reportProgress(size);
        }
        callback(err, body, info);
      });
    });
  });
}

async function runPool(items, concurrency, worker) {
  let index = 0;
  const total = items.length;
  const errors = [];

  async function runner() {
    while (index < total) {
      const current = index;
      index += 1;
      try {
        await worker(items[current], current);
      } catch (error) {
        errors.push(error);
      }
    }
  }

  const runners = Array.from({ length: Math.min(concurrency, total) }, () =>
    runner()
  );
  await Promise.all(runners);

  if (errors.length) {
    throw errors[0];
  }
}

function buildPublicUrl(domain, key) {
  if (!domain) {
    return "";
  }
  return `${domain}/${key}`;
}

function getRefreshDomains(config) {
  const domains = new Set();
  if (config.domain) {
    domains.add(config.domain.replace(/\/$/, ""));
  }
  for (const item of config.refreshDomains || []) {
    if (item) {
      domains.add(String(item).replace(/\/$/, ""));
    }
  }
  return [...domains];
}

function refreshCdnUrls(qiniu, mac, domains, uploadedItems) {
  if (!domains.length || !uploadedItems.length) {
    return Promise.resolve();
  }

  const urls = [];
  for (const domain of domains) {
    for (const item of uploadedItems) {
      urls.push(buildPublicUrl(domain, item.key));
    }
  }

  const uniqueUrls = [...new Set(urls)];
  console.log(`\n刷新 CDN 缓存（${uniqueUrls.length} 个 URL）...`);

  return new Promise((resolve, reject) => {
    const cdnManager = new qiniu.cdn.CdnManager(mac);
    cdnManager.refreshUrls(uniqueUrls, (err, body, info) => {
      if (err) {
        reject(err);
        return;
      }
      if (info?.statusCode !== 200) {
        reject(
          new Error(
            `CDN 刷新失败: HTTP ${info?.statusCode} ${JSON.stringify(body)}`
          )
        );
        return;
      }

      const successCount =
        body?.successCount ?? (body?.code === 200 ? uniqueUrls.length : 0);
      console.log(`CDN 刷新已提交，成功 ${successCount}/${uniqueUrls.length}`);
      uniqueUrls.forEach((url) => console.log(`  ${url}`));
      resolve(body);
    });
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (!options.localDir) {
    usage();
    process.exit(1);
  }

  const localDir = path.resolve(options.localDir);
  if (!fs.existsSync(localDir) || !fs.statSync(localDir).isDirectory()) {
    throw new Error(`本地目录不存在或不是文件夹: ${localDir}`);
  }

  const prefix = (options.prefix || path.basename(localDir))
    .replace(/^\/+|\/+$/g, "")
    .replace(/\\/g, "/");

  const qiniu = await loadQiniu();
  const config = readQiniuConfig({ configPath: options.configPath });
  const files = walkFiles(localDir).sort((a, b) => a.size - b.size);
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const hasLargeFile = files.some((file) => file.size > RESUME_THRESHOLD);

  if (!files.length) {
    console.log("目录中没有可上传的文件");
    return;
  }

  console.log("七牛云上传");
  console.log(`  本地目录: ${localDir}`);
  console.log(`  存储空间: ${config.bucket}`);
  console.log(`  机房区域: ${config.zone}`);
  console.log(`  远程前缀: ${prefix || "(根路径)"}`);
  console.log(`  文件数量: ${files.length}`);
  console.log(`  总大小:   ${formatBytes(totalBytes)}`);
  console.log(`  并发数量: ${options.concurrency}`);
  if (hasLargeFile && options.concurrency > 1) {
    console.log("  提示: 含大文件时建议 --concurrency 1，便于查看每个文件进度");
  }
  if (options.dryRun) {
    console.log("  模式: dry-run（不实际上传）\n");
  } else {
    console.log("  覆盖策略: 远端同名文件会先删除再上传");
    console.log("");
  }

  const tasks = files.map((file) => ({
    ...file,
    key: prefix ? `${prefix}/${file.relativePath}` : file.relativePath,
  }));

  if (options.dryRun) {
    tasks.forEach((task, index) => {
      console.log(
        `  [${index + 1}/${tasks.length}] ${task.key}  (${formatBytes(task.size)})`
      );
    });
    return;
  }

  const uploader = createUploader(qiniu, config);
  const uploaded = [];
  const startedAt = Date.now();

  await runPool(tasks, options.concurrency, async (task, taskIndex) => {
    const result = await uploadFile(uploader, task, {
      index: taskIndex + 1,
      total: tasks.length,
    });
    uploaded.push(result);
  });

  const totalDuration = formatDuration(Date.now() - startedAt);
  const overwrittenCount = uploaded.filter((item) => item.overwritten).length;
  console.log(
    `\n全部上传完成：${uploaded.length} 个文件，覆盖 ${overwrittenCount} 个，总耗时 ${totalDuration}`
  );

  const refreshDomains = getRefreshDomains(config);
  if (refreshDomains.length) {
    try {
      await refreshCdnUrls(qiniu, uploader.mac, refreshDomains, uploaded);
    } catch (error) {
      console.warn(`CDN 刷新失败（文件已上传成功）: ${error.message}`);
      console.warn("可稍后在七牛控制台手动刷新，或访问 URL 时加 ?r=时间戳 验证");
    }
  } else {
    console.log("\n未配置 QINIU_DOMAIN，跳过 CDN 刷新");
  }

  if (config.domain) {
    console.log("\n访问地址（若仍看到旧内容，请加 ?r=时间戳）:");
    for (const item of uploaded) {
      console.log(`  ${buildPublicUrl(config.domain, item.key)}`);
    }
  }
}

main().catch((error) => {
  console.error("\n上传失败:", error.message || error);
  process.exit(1);
});
