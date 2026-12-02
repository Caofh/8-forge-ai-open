<script setup lang="ts">
defineProps<{
  name: string
}>()
</script>

<template>
  <!-- run_command: 终端提示符 -->
  <svg v-if="name === 'run_command'" viewBox="0 0 16 16" aria-hidden="true">
    <path
      fill="currentColor"
      d="M3.25 3.5h9.5a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1zm0 1v7h9.5v-7H3.25zM4.6 6.1l1.5 1.5-1.5 1.5-.7-.7L5.1 7.5 3.9 6.3l.7-.7zm1.4 4.4h4.5v-1H6v1z"
    />
  </svg>

  <!-- open_terminal: macOS 终端窗口 -->
  <svg v-else-if="name === 'open_terminal'" viewBox="0 0 16 16" aria-hidden="true">
    <path
      fill="currentColor"
      d="M3.25 3.25h9.5a.75.75 0 0 1 .75.75v8.25a.75.75 0 0 1-.75.75h-9.5a.75.75 0 0 1-.75-.75V4a.75.75 0 0 1 .75-.75zm0 1v8.25h9.5V4.25H3.25z"
    />
    <path fill="currentColor" d="M4.75 5.35a.55.55 0 1 0 0-1.1.55.55 0 0 0 0 1.1z" />
    <path fill="currentColor" d="M6.5 5.35a.55.55 0 1 0 0-1.1.55.55 0 0 0 0 1.1z" />
    <path fill="currentColor" d="M8.25 5.35a.55.55 0 1 0 0-1.1.55.55 0 0 0 0 1.1z" />
    <path fill="currentColor" d="M4.75 7.5h6.5v1.15H4.75V7.5z" />
    <path fill="currentColor" d="M4.75 9.35h4.25v1.15H4.75V9.35z" />
  </svg>

  <!-- web_search: 放大镜 -->
  <svg v-else-if="name === 'web_search'" viewBox="0 0 16 16" aria-hidden="true">
    <path
      fill="currentColor"
      d="M7 2.25a4.75 4.75 0 1 0 2.98 8.38l2.45 2.45a.6.6 0 0 0 .85-.85L10.83 9.78A4.75 4.75 0 0 0 7 2.25zm0 1.2a3.55 3.55 0 1 1 0 7.1 3.55 3.55 0 0 1 0-7.1z"
    />
  </svg>

  <!-- read_file -->
  <svg v-else-if="name === 'read_file'" viewBox="0 0 16 16" aria-hidden="true">
    <path
      fill="currentColor"
      d="M4.5 2.5h7a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 11V4a1.5 1.5 0 0 1 1.5-1.5zm0 1.5V11h7V4h-7zm1.5 1.5h4v1h-4v-1zm0 2h4v1h-4v-1z"
    />
  </svg>

  <!-- write_file -->
  <svg v-else-if="name === 'write_file'" viewBox="0 0 16 16" aria-hidden="true">
    <path
      fill="currentColor"
      d="M4.5 2.5h5.1L12.5 5.4V11a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 11V4a1.5 1.5 0 0 1 1.5-1.5zm0 1.5V11h7V5.9L9.6 4H4.5zm4.9 0.35 1.55 1.55-4.2 4.2-1.1-.25-.25-1.1 4.2-4.2z"
    />
  </svg>

  <!-- search_replace -->
  <svg v-else-if="name === 'search_replace'" viewBox="0 0 16 16" aria-hidden="true">
    <path
      fill="currentColor"
      d="M11.1 1.5a1.4 1.4 0 0 1 2 2L5.2 11.4 2.5 12l.6-2.7L11.1 1.5zM2 13.5h12v1.5H2v-1.5z"
    />
  </svg>

  <!-- run_workflow: 分支汇入的流程（调用另一条工作流） -->
  <svg v-else-if="name === 'run_workflow' || name === 'create_workflow' || name === 'update_workflow' || name === 'read_workflow' || name === 'delete_workflow'" viewBox="0 0 16 16" aria-hidden="true">
    <path
      fill="currentColor"
      d="M2.6 2.4h2.2a.7.7 0 0 1 .6.33L8 7.05l2.6-4.32a.7.7 0 0 1 .6-.33h2.2a.5.5 0 0 1 .42.77l-3.3 5.48 3.3 5.48a.5.5 0 0 1-.42.77h-2.2a.7.7 0 0 1-.6-.33L8 10.25l-2.6 4.32a.7.7 0 0 1-.6.33H2.6a.5.5 0 0 1-.42-.77l3.3-5.48-3.3-5.48a.5.5 0 0 1 .42-.77z"
    />
  </svg>

  <!-- 定时任务的增删改读：时钟（与侧栏「定时任务」语义一致） -->
  <svg v-else-if="name === 'create_scheduled_task' || name === 'update_scheduled_task' || name === 'read_scheduled_task' || name === 'delete_scheduled_task'" viewBox="0 0 16 16" aria-hidden="true">
    <path
      fill="currentColor"
      d="M8 1.2a6.8 6.8 0 1 1 0 13.6A6.8 6.8 0 0 1 8 1.2Zm0 1.5a5.3 5.3 0 1 0 0 10.6A5.3 5.3 0 0 0 8 2.7Zm-.05 1.6h1.1v3.75l2.5 1.44-.55.95-3.05-1.76V4.3Z"
    />
  </svg>

  <!-- read_data_record: 数据圆柱（与侧栏「重要数据」图标同形） -->
  <svg v-else-if="name === 'read_data_record'" viewBox="0 0 16 16" aria-hidden="true">
    <path
      fill="currentColor"
      d="M8 1.5c3.04 0 5.5 1.05 5.5 2.35v8.3c0 1.3-2.46 2.35-5.5 2.35S2.5 13.45 2.5 12.15v-8.3C2.5 2.55 4.96 1.5 8 1.5Zm0 1.2c-2.55 0-4.3.78-4.3 1.15s1.75 1.15 4.3 1.15 4.3-.78 4.3-1.15S10.55 2.7 8 2.7Zm4.3 3.1c-.9.55-2.5.9-4.3.9s-3.4-.35-4.3-.9v2.4c0 .37 1.75 1.15 4.3 1.15s4.3-.78 4.3-1.15V5.8Zm0 3.9c-.9.55-2.5.9-4.3.9s-3.4-.35-4.3-.9v2.45c0 .37 1.75 1.15 4.3 1.15s4.3-.78 4.3-1.15V9.7Z"
    />
  </svg>

  <!-- create_document / update_document / read_document / delete_document:
       一张带折角的文档（与侧栏「文档-写作」图标同形） -->
  <svg
    v-else-if="name === 'create_document' || name === 'update_document' || name === 'read_document' || name === 'delete_document'"
    viewBox="0 0 16 16"
    aria-hidden="true"
  >
    <path
      fill="currentColor"
      d="M4.5 1.75h4.19c.2 0 .39.08.53.22l2.56 2.56c.14.14.22.33.22.53v8.19a1.25 1.25 0 0 1-1.25 1.25h-6.25A1.25 1.25 0 0 1 3.25 13.25V3A1.25 1.25 0 0 1 4.5 1.75Zm4.25 1.4v1.85c0 .28.22.5.5.5h1.85l-2.35-2.35ZM4.5 3v10.25h6.25V6.7H9.25a1.7 1.7 0 0 1-1.7-1.7V3H4.5Zm1.1 6.05h3.8v1.1H5.6v-1.1Zm0-2.2h2.4v1.1H5.6v-1.1Z"
    />
  </svg>

  <svg v-else viewBox="0 0 16 16" aria-hidden="true">
    <path
      fill="currentColor"
      d="M4.5 2.5h7a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 11V4a1.5 1.5 0 0 1 1.5-1.5zm0 1.5V11h7V4h-7z"
    />
  </svg>
</template>
