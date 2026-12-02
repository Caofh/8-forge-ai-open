-- 8ForgeAi 工作流分享表
--
-- 用途：把「本地工作流」整体（节点、连线、变量、位置、标题等全部信息）存到线上，
--       由服务端生成一个分享秘钥；接收方在客户端里输入秘钥即可把这条工作流复制到自己的机器上。
--
-- 与 8ForgeAi_md_document 的关系：同一套交互思路（免鉴权 test=1 + 白名单入参 + 服务端自动维护时间），
-- 但「取用」的凭据不同 —— 文档靠 id，工作流靠 share_key（id 是自增主键，暴露出去等于可枚举）。
--
-- 字符集说明：故意用 utf8mb4（不是库默认的 utf8）。工作流内容里可能出现 emoji（节点名、变量值），
--             utf8（3 字节）存不下 4 字节字符，写入会直接报 Incorrect string value。
--
-- 执行方式（测试库 / 线上库各执行一次；表已存在时不会改动任何数据）：
--   mysql -h<测试库主机> -u<测试库用户> -p <测试库名> < 8ForgeAi_workflow_share.sql
--   mysql -h<线上库主机> -u<线上库用户> -p <线上库名> < 8ForgeAi_workflow_share.sql

CREATE TABLE IF NOT EXISTS `8ForgeAi_workflow_share` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT COMMENT '主键ID',
  `share_key` varchar(64) NOT NULL COMMENT '分享秘钥（接收方凭此获取工作流；可重置）',
  `workflow_title` varchar(255) NOT NULL DEFAULT '' COMMENT '工作流标题',
  `workflow_content` longtext NOT NULL COMMENT '工作流内容（完整 JSON：名称/描述/版本/节点/连线/变量等）',
  `status` varchar(10) NOT NULL DEFAULT '1' COMMENT '状态(1:有效；0:已失效)',
  `create_time` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `update_time` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_share_key` (`share_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='8ForgeAi 工作流分享表';
