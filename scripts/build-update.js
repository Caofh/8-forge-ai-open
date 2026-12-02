#!/usr/bin/env node

import { execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "fs-extra";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * 构建更新包的脚本
 * 使用方法: node scripts/build-update.js [版本号] [更新描述]
 */
async function buildUpdatePackage() {
  const args = process.argv.slice(2);
  const version = args[0];
  const description = args[1] || "";

  if (!version) {
    console.error(
      "请提供版本号: node scripts/build-update.js [版本号] [更新描述]"
    );
    process.exit(1);
  }

  // 验证版本号格式
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    console.error("版本号格式错误，应为 x.y.z 格式");
    process.exit(1);
  }

  console.log(`开始构建版本 ${version} 的更新包...`);

  try {
    // // 创建临时目录
    // const tempDir = path.join(__dirname, "../temp-update");
    const outputDir = path.join(__dirname, "../release/update-files");

    // await fs.ensureDir(tempDir);
    await fs.ensureDir(outputDir);

    const updateFileName = `8-forge-ai-update-${version}-${process.platform}-${process.arch}.dmg`;
    const updatePath = path.join(outputDir, updateFileName);

    // zip.writeZip(updatePath);
    const dmgSourcePath = path.join(__dirname, `../release/${version}/8-forge-ai-Mac-${version}-arm64-Installer.dmg`);
    // console.log(dmgSourcePath);
    // console.log(updatePath);
    const hasAppleDmg = fs.existsSync(dmgSourcePath);
    if (hasAppleDmg) {
      execSync(`cp -rf ${dmgSourcePath} ${updatePath}`);
    }
    // 计算更新包大小
    const updateStats = hasAppleDmg ? await fs.stat(dmgSourcePath) : 0;

    // inter芯片的dmg包---
    const updateFileNameInter = `8-forge-ai-update-${version}-${process.platform}.dmg`;
    const updatePathInter = path.join(outputDir, updateFileNameInter);
    const dmgSourcePathInter = path.join(__dirname, `../release/${version}/8-forge-ai-Mac-${version}-x64-Installer.dmg`);
    const hasInterDmg = fs.existsSync(dmgSourcePathInter);
    if (hasInterDmg) {
      execSync(`cp -rf ${dmgSourcePathInter} ${updatePathInter}`);
    }
    const updateStatsInter = hasInterDmg ? await fs.stat(dmgSourcePathInter) : 0;
    // inter芯片的dmg包---

    const aliPathDir = process.env.UPDATE_PATH_DIR || `https://your-domain.example.com/resource/updates`;
    const qiniuPathDir = process.env.UPDATE_CDN_DIR || `https://cdn.your-domain.example.com/updates`;

    // 创建更新信息文件
    const updateInfo = {
      version: version,
      description: description,
      size: updateStats.size,
      sizeInter: updateStatsInter.size,
      name: updateFileName,
      nameInter: updateFileNameInter,
      downloadUrl: hasAppleDmg ? `${aliPathDir}/${updateFileName}` : '',
      downloadUrlInter: hasInterDmg ? `${aliPathDir}/${updateFileNameInter}` : '',
      downloadUrlQiniu: hasAppleDmg ? `${qiniuPathDir}/${updateFileName}` : '',
      downloadUrlInterQiniu: hasInterDmg ? `${qiniuPathDir}/${updateFileNameInter}` : '',
      platform: process.platform,
      arch: process.arch,
      // buildTime: manifest.buildTime,
      // files: manifest.files.length,
    };

    const updateInfoPath = path.join(outputDir, `update-info-latest.json`);
    await fs.writeJson(updateInfoPath, updateInfo, { spaces: 2 });
  } catch (error) {
    console.error("构建更新包失败:", error);
    process.exit(1);
  }
}

// 运行构建
buildUpdatePackage();
