import { z } from "zod";

export const TelemetryLevelSchema = z.enum(["minimal", "lite", "standard", "deep"]);
export const CollectorGroupSchema = z.enum([
  "system",
  "placement",
  "github",
  "processes",
  "network",
  "workspace",
  "tools",
]);
export const StepNameSourceSchema = z.enum(["github_api", "runner_worker", "fallback"]);
export const DiskTransportSchema = z.enum([
  "nvme",
  "virtio",
  "scsi_or_virtual",
  "ublk",
  "tmpfs",
  "unknown",
]);
export const PhaseBucketSchema = z.enum([
  "setup",
  "checkout",
  "os_toolchain",
  "cache_restore",
  "cache_save",
  "cache_lifecycle",
  "dependencies",
  "build",
  "lint_typecheck",
  "test",
  "post_cleanup",
  "other",
]);
export const BottleneckBadgeSchema = z.enum([
  "memory_psi_pressure",
  "disk_io_bound",
  "cpu_saturated_multi",
  "single_core_bound",
  "network_mirror_bound",
  "idle_external_wait",
  "balanced_light",
  "none",
]);
export const FindingSeveritySchema = z.enum(["critical", "warning", "tip", "info"]);

export const ActionRefInfoSchema = z.object({
  slug: z.string().max(4096),
  ref_label: z.string().max(4096).nullable().optional().default(null),
  is_sha_pinned: z.boolean().optional().default(false),
});

export const MachinePlacementSchema = z.object({
  cloud_provider: z.string().max(4096).nullable().optional().default(null),
  region: z.string().max(4096).nullable().optional().default(null),
  availability_zone: z.string().max(4096).nullable().optional().default(null),
  availability_zone_id: z.string().max(4096).nullable().optional().default(null),
  instance_type: z.string().max(4096).nullable().optional().default(null),
  capacity_type: z.string().max(4096).nullable().optional().default(null),
  asn: z.number().nullable().optional().default(null),
  as_org: z.string().max(4096).nullable().optional().default(null),
  cf_colo: z.string().max(4096).nullable().optional().default(null),
  country: z.string().max(4096).nullable().optional().default(null),
  egress_region: z.string().max(4096).nullable().optional().default(null),
  region_source: z.string().max(4096).nullable().optional().default(null),
  confidence: z.string().max(4096).nullable().optional().default(null),
  evidence: z.array(z.string().max(4096)).max(256).optional().default([]),
});

export const CgroupLimitsSchema = z.object({
  version: z.number().int().nonnegative().optional().default(0),
  in_container: z.boolean().optional().default(false),
  cpu_quota_cores: z.number().nullable().optional().default(null),
  mem_limit_mib: z.number().nullable().optional().default(null),
  cpu_throttled_periods: z.number().nullable().optional().default(null),
  cpu_throttled_ms: z.number().nullable().optional().default(null),
  mem_peak_mib: z.number().nullable().optional().default(null),
  mem_oom_events: z.number().nullable().optional().default(null),
  mem_oom_kill_events: z.number().nullable().optional().default(null),
  mem_high_events: z.number().nullable().optional().default(null),
  mem_max_events: z.number().nullable().optional().default(null),
});

export const PassiveRttSampleSchema = z.object({
  target: z.string().max(4096),
  dns_ms: z.number().nullable().optional().default(null),
  ttfb_ms: z.number().nonnegative(),
  total_ms: z.number().nonnegative(),
});

export const NetworkHealthSummarySchema = z.object({
  tcp_retrans_segs: z.number().nonnegative().optional().default(0),
  tcp_out_segs: z.number().nonnegative().optional().default(0),
  tcp_retrans_pct: z.number().nonnegative().optional().default(0),
  tcp_in_errs: z.number().nonnegative().optional().default(0),
  peak_sockets_used: z.number().nullable().optional().default(null),
  peak_tcp_inuse: z.number().nullable().optional().default(null),
  nic_speed_mbps: z.number().nullable().optional().default(null),
  nic_mtu: z.number().nullable().optional().default(null),
  passive_rtts: z.array(PassiveRttSampleSchema).max(256).optional().default([]),
});

export const LinkerSummarySchema = z.object({
  detected_linkers: z.array(z.string().max(4096)).max(64).optional().default([]),
  dominant_linker: z.string().max(4096).nullable().optional().default(null),
  link_invocations: z.number().nonnegative().optional().default(0),
  link_duration_ms: z.number().nonnegative().optional().default(0),
  link_cpu_ms: z.number().nonnegative().optional().default(0),
  link_peak_rss_mib: z.number().nonnegative().optional().default(0),
  detected_jobs_flags: z.array(z.string().max(4096)).max(64).optional().default([]),
});

export const CompilerCacheStatsSchema = z.object({
  tool: z.string().max(4096),
  hits: z.number().nonnegative(),
  misses: z.number().nonnegative(),
  hit_rate_pct: z.number().nonnegative(),
  cache_size_mib: z.number().nullable().optional().default(null),
});

export const TurboTraceSummarySchema = z.object({
  runs_parsed: z.number().nonnegative().optional().default(0),
  total_tasks: z.number().nonnegative().optional().default(0),
  local_hits: z.number().nonnegative().optional().default(0),
  remote_hits: z.number().nonnegative().optional().default(0),
  misses: z.number().nonnegative().optional().default(0),
});

export const CargoTimingsSummarySchema = z.object({
  reports_found: z.number().nonnegative().optional().default(0),
  units_compiled: z.number().nullable().optional().default(null),
  total_duration_ms: z.number().nullable().optional().default(null),
});

export const WarmstashCacheHandoffSchema = z.object({
  hit_kind: z.string().max(4096).nullable().optional().default(null),
  mount_backend: z.string().max(4096).nullable().optional().default(null),
  mount_ms: z.number().nullable().optional().default(null),
  save_ms: z.number().nullable().optional().default(null),
  fetched_bytes: z.number().nullable().optional().default(null),
  delta_bytes: z.number().nullable().optional().default(null),
  dirty_files: z.number().nullable().optional().default(null),
  cf_colo: z.string().max(4096).nullable().optional().default(null),
});

export const ToolTracesSchema = z.object({
  ccache: CompilerCacheStatsSchema.nullable().optional().default(null),
  sccache: CompilerCacheStatsSchema.nullable().optional().default(null),
  turbo: TurboTraceSummarySchema.nullable().optional().default(null),
  cargo_timings: CargoTimingsSummarySchema.nullable().optional().default(null),
  warmstash_cache: WarmstashCacheHandoffSchema.nullable().optional().default(null),
});

export const RunContextSchema = z
  .object({
    repository: z.string().max(4096).nullable().optional().default(null),
    repository_id: z.number().nullable().optional().default(null),
    workflow: z.string().max(4096).nullable().optional().default(null),
    job_id_hint: z.string().max(4096).nullable().optional().default(null),
    job_name: z.string().max(4096).nullable().optional().default(null),
    run_id: z.number().nullable().optional().default(null),
    run_attempt: z.number().nullable().optional().default(null),
    event_name: z.string().max(4096).nullable().optional().default(null),
    git_ref: z.string().max(4096).nullable().optional().default(null),
    runner_name: z.string().max(4096).nullable().optional().default(null),
    runner_os: z.string().max(4096).nullable().optional().default(null),
    runner_arch: z.string().max(4096).nullable().optional().default(null),
    runner_image_os: z.string().max(4096).nullable().optional().default(null),
    runner_image_version: z.string().max(4096).nullable().optional().default(null),
    runner_environment: z.string().max(4096).nullable().optional().default(null),
    runner_labels: z.array(z.string().max(4096)).max(256).optional().default([]),
    runner_group: z.string().max(4096).nullable().optional().default(null),
    runner_provider: z.string().max(4096).nullable().optional().default(null),
    runner_provider_confidence: z.string().max(4096).nullable().optional().default(null),
    runner_provider_evidence: z.array(z.string().max(4096)).max(256).optional().default([]),
    git_sha: z.string().max(4096).nullable().optional().default(null),
    git_base_ref: z.string().max(4096).nullable().optional().default(null),
    git_head_ref: z.string().max(4096).nullable().optional().default(null),
    git_ref_type: z.string().max(4096).nullable().optional().default(null),
    workflow_ref: z.string().max(4096).nullable().optional().default(null),
    run_number: z.number().nullable().optional().default(null),
    actor_kind: z.string().max(4096).nullable().optional().default(null),
    job_id: z.number().nullable().optional().default(null),
    job_html_url: z.string().max(4096).nullable().optional().default(null),
    runner_id: z.number().nullable().optional().default(null),
    runner_group_id: z.number().nullable().optional().default(null),
    queue_wait_ms: z.number().nullable().optional().default(null),
    setup_job_ms: z.number().nullable().optional().default(null),
    workflow_job_count: z.number().nullable().optional().default(null),
    workflow_failed_jobs: z.number().nullable().optional().default(null),
    workflow_critical_path_share: z.number().nullable().optional().default(null),
    repository_visibility: z.string().max(4096).nullable().optional().default(null),
    action_inventory: z.array(ActionRefInfoSchema).max(512).optional().default([]),
    step_name_source: StepNameSourceSchema.optional().default("fallback"),
    pre_started_at_utc: z.string().max(4096).optional().default(""),
    post_ended_at_utc: z.string().max(4096).nullable().optional().default(null),
    job_duration_ms: z.number().nonnegative().optional().default(0),
  })
  ;

export const HardwareFingerprintSchema = z
  .object({
    os_family: z.string().max(4096).optional().default("unknown"),
    arch: z.string().max(4096).optional().default("unknown"),
    cpu_vendor: z.string().max(4096).nullable().optional().default(null),
    cpu_model: z.string().max(4096).optional().default("unknown"),
    cpu_sku_key: z.string().max(4096).nullable().optional().default(null),
    cpu_sku_tier: z.string().max(4096).nullable().optional().default(null),
    cpu_reference_index: z.number().nullable().optional().default(null),
    logical_cpus: z.number().nonnegative().optional().default(1),
    physical_cores: z.number().nullable().optional().default(null),
    hypervisor: z.string().max(4096).nullable().optional().default(null),
    dmi_sys_vendor: z.string().max(4096).nullable().optional().default(null),
    dmi_product_name: z.string().max(4096).nullable().optional().default(null),
    dmi_bios_version: z.string().max(4096).nullable().optional().default(null),
    kernel_release: z.string().max(4096).optional().default("unknown"),
    kernel_advisories: z.array(z.string().max(4096)).max(256).optional().default([]),
    mem_total_mib: z.number().nonnegative().optional().default(0),
    swap_total_mib: z.number().nonnegative().optional().default(0),
    erofs_loaded: z.boolean().optional().default(false),
    overlay_loaded: z.boolean().optional().default(false),
    psi_available: z.boolean().optional().default(false),
    region_hint: z.string().max(4096).nullable().optional().default(null),
    asn_hint: z.number().nullable().optional().default(null),
    dmi_chassis_asset_tag: z.string().max(4096).nullable().optional().default(null),
    dmi_board_vendor: z.string().max(4096).nullable().optional().default(null),
    cpu_isa_flags: z.array(z.string().max(4096)).max(256).optional().default([]),
    cpu_l2_cache_kib: z.number().nullable().optional().default(null),
    cpu_l3_cache_kib: z.number().nullable().optional().default(null),
    numa_nodes: z.number().nullable().optional().default(null),
    smt_active: z.boolean().nullable().optional().default(null),
    cpu_max_mhz: z.number().nullable().optional().default(null),
    cpu_cur_mhz: z.number().nullable().optional().default(null),
    in_container: z.boolean().optional().default(false),
    kernel_cloud_flavor: z.string().max(4096).nullable().optional().default(null),
  })
  ;

export const MountInfoSchema = z
  .object({
    path: z.string().max(4096),
    device: z.string().max(4096).nullable().optional().default(null),
    parent_block_dev: z.string().max(4096).nullable().optional().default(null),
    dev_id: z.number().optional().default(0),
    fs_type: z.string().max(4096).nullable().optional().default(null),
    transport: DiskTransportSchema.optional().default("unknown"),
    is_ephemeral: z.boolean().optional().default(false),
    total_mib: z.number().nonnegative().optional().default(0),
    start_avail_mib: z.number().nonnegative().optional().default(0),
    min_avail_mib: z.number().nonnegative().optional().default(0),
    end_avail_mib: z.number().nonnegative().optional().default(0),
    rotational: z.boolean().nullable().optional().default(null),
    scheduler: z.string().max(4096).nullable().optional().default(null),
    mount_options: z.array(z.string().max(4096)).max(128).optional().default([]),
    block_model: z.string().max(4096).nullable().optional().default(null),
    queue_nr_requests: z.number().nullable().optional().default(null),
    inodes_total: z.number().nullable().optional().default(null),
    start_avail_inodes: z.number().nullable().optional().default(null),
    min_avail_inodes: z.number().nullable().optional().default(null),
    end_avail_inodes: z.number().nullable().optional().default(null),
  })
  ;

export const StorageTopologySchema = z
  .object({
    mounts: z.array(MountInfoSchema).max(20000).optional().default([]),
    workspace_mount_path: z.string().max(4096).nullable().optional().default(null),
    workspace_dev_id: z.number().nullable().optional().default(null),
    tmp_dev_id: z.number().nullable().optional().default(null),
    shm_dev_id: z.number().nullable().optional().default(null),
    cross_device_workspace_tmp: z.boolean().optional().default(false),
    network_interfaces: z.array(z.string().max(4096)).max(256).optional().default([]),
  })
  ;

export const DiskDevSampleSchema = z.object({
  dev: z.string().max(4096),
  read_kib: z.number().nonnegative(),
  write_kib: z.number().nonnegative(),
  read_ops: z.number().nonnegative(),
  write_ops: z.number().nonnegative(),
  io_ms: z.number().nonnegative(),
  read_ms: z.number().nonnegative().optional().default(0),
  write_ms: z.number().nonnegative().optional().default(0),
});

export const NetIfaceSampleSchema = z.object({
  iface: z.string().max(4096),
  rx_kib: z.number().nonnegative(),
  tx_kib: z.number().nonnegative(),
});

export const DiskDevSummarySchema = z.object({
  device: z.string().max(4096),
  transport: DiskTransportSchema.optional().default("unknown"),
  read_mib: z.number().nonnegative(),
  write_mib: z.number().nonnegative(),
  read_ops: z.number().nonnegative(),
  write_ops: z.number().nonnegative(),
  io_ms: z.number().nonnegative(),
  avg_read_ms: z.number().nullable().optional().default(null),
  avg_write_ms: z.number().nullable().optional().default(null),
});

export const NetIfaceSummarySchema = z.object({
  iface: z.string().max(4096),
  rx_mib: z.number().nonnegative(),
  tx_mib: z.number().nonnegative(),
});

export const Sample1HzSchema = z
  .object({
    t_ms: z.number().nonnegative(),
    active_cores: z.number().nonnegative(),
    cpu_user_pct: z.number(),
    cpu_sys_pct: z.number(),
    cpu_iowait_pct: z.number(),
    cpu_steal_pct: z.number(),
    per_core_busy_pct: z.array(z.number()).max(1024).optional().default([]),
    mem_used_mib: z.number().nonnegative(),
    mem_avail_mib: z.number().nonnegative(),
    mem_cached_mib: z.number().nonnegative().optional().default(0),
    mem_dirty_mib: z.number().nonnegative().optional().default(0),
    mem_shmem_mib: z.number().nonnegative().optional().default(0),
    mem_writeback_mib: z.number().nonnegative().optional().default(0),
    swap_used_mib: z.number().nonnegative().optional().default(0),
    psi_cpu_some_pct: z.number().nullable().optional().default(null),
    psi_mem_some_pct: z.number().nullable().optional().default(null),
    psi_mem_full_pct: z.number().nullable().optional().default(null),
    psi_io_some_pct: z.number().nullable().optional().default(null),
    psi_io_full_pct: z.number().nullable().optional().default(null),
    disk_read_kib_s: z.number().nonnegative().optional().default(0),
    disk_write_kib_s: z.number().nonnegative().optional().default(0),
    disk_read_iops: z.number().nonnegative().optional().default(0),
    disk_write_iops: z.number().nonnegative().optional().default(0),
    disk_io_util_pct: z.number().nonnegative().optional().default(0),
    net_rx_kib_s: z.number().nonnegative().optional().default(0),
    net_tx_kib_s: z.number().nonnegative().optional().default(0),
    root_avail_mib: z.number().nonnegative().optional().default(0),
    workspace_avail_mib: z.number().nullable().optional().default(null),
    mnt_avail_mib: z.number().nullable().optional().default(null),
    disk_devs: z.array(DiskDevSampleSchema).max(20000).optional().default([]),
    net_ifaces: z.array(NetIfaceSampleSchema).max(20000).optional().default([]),
    procs_running: z.number().nullable().optional().default(null),
    procs_blocked: z.number().nullable().optional().default(null),
    ctxt_per_s: z.number().nullable().optional().default(null),
    forks_per_s: z.number().nullable().optional().default(null),
    oom_kills_delta: z.number().nullable().optional().default(null),
    pswpin_per_s: z.number().nullable().optional().default(null),
    pswpout_per_s: z.number().nullable().optional().default(null),
    pgmajfault_per_s: z.number().nullable().optional().default(null),
    allocstall_delta: z.number().nullable().optional().default(null),
    fd_allocated: z.number().nullable().optional().default(null),
    fd_max: z.number().nullable().optional().default(null),
    cgroup_throttled_ms_delta: z.number().nullable().optional().default(null),
    cgroup_mem_current_mib: z.number().nullable().optional().default(null),
    tcp_retrans_delta: z.number().nullable().optional().default(null),
    tcp_out_segs_delta: z.number().nullable().optional().default(null),
    tcp_in_errs_delta: z.number().nullable().optional().default(null),
    sockets_used: z.number().nullable().optional().default(null),
    tcp_inuse: z.number().nullable().optional().default(null),
  })
  ;

export const StepSummarySchema = z
  .object({
    index: z.number().int().nonnegative(),
    api_step_number: z.number().nullable().optional().default(null),
    name: z.string().max(4096),
    name_source: StepNameSourceSchema.optional().default("fallback"),
    bucket: PhaseBucketSchema.optional().default("other"),
    conclusion: z.string().max(4096).nullable().optional().default(null),
    start_ms: z.number().nonnegative(),
    end_ms: z.number().nonnegative(),
    duration_ms: z.number().nonnegative(),
    sample_count: z.number().nonnegative().optional().default(0),
    avg_active_cores: z.number().nonnegative().optional().default(0),
    p95_active_cores: z.number().nonnegative().optional().default(0),
    cpu_core_seconds: z.number().nonnegative().optional().default(0),
    max_single_core_pct: z.number().nonnegative().optional().default(0),
    cpu_user_pct: z.number().optional().default(0),
    cpu_sys_pct: z.number().optional().default(0),
    cpu_iowait_pct: z.number().optional().default(0),
    cpu_steal_pct: z.number().optional().default(0),
    start_mem_used_mib: z.number().nonnegative().optional().default(0),
    peak_mem_used_mib: z.number().nonnegative().optional().default(0),
    peak_mem_delta_mib: z.number().optional().default(0),
    min_mem_avail_mib: z.number().nonnegative().optional().default(0),
    peak_swap_used_mib: z.number().nonnegative().optional().default(0),
    peak_mem_shmem_mib: z.number().nonnegative().optional().default(0),
    peak_mem_dirty_mib: z.number().nonnegative().optional().default(0),
    psi_cpu_some_avg_pct: z.number().nullable().optional().default(null),
    psi_mem_some_avg_pct: z.number().nullable().optional().default(null),
    psi_mem_full_max_pct: z.number().nullable().optional().default(null),
    psi_io_some_avg_pct: z.number().nullable().optional().default(null),
    psi_io_full_max_pct: z.number().nullable().optional().default(null),
    disk_read_mib: z.number().nonnegative().optional().default(0),
    disk_write_mib: z.number().nonnegative().optional().default(0),
    disk_read_ops: z.number().nonnegative().optional().default(0),
    disk_write_ops: z.number().nonnegative().optional().default(0),
    disk_io_ms: z.number().nonnegative().optional().default(0),
    disk_io_util_avg_pct: z.number().nonnegative().optional().default(0),
    disk_devices: z.array(DiskDevSummarySchema).max(20000).optional().default([]),
    disk_space_delta_mib: z.number().optional().default(0),
    peak_disk_space_delta_mib: z.number().optional().default(0),
    min_root_avail_mib: z.number().nullable().optional().default(null),
    net_rx_mib: z.number().nonnegative().optional().default(0),
    net_tx_mib: z.number().nonnegative().optional().default(0),
    net_interfaces: z.array(NetIfaceSummarySchema).max(20000).optional().default([]),
    bottleneck_badge: BottleneckBadgeSchema.optional().default("none"),
    observed_commands: z.array(z.string().max(4096)).max(2000).optional().default([]),
    is_substage: z.boolean().optional().default(false),
    skipped: z.boolean().optional().default(false),
  })
  ;

export const ProcessSpanSchema = z
  .object({
    step_index: z.number().nullable().optional().default(null),
    pid: z.number(),
    ppid: z.number(),
    start_ms: z.number().nonnegative(),
    end_ms: z.number().nonnegative(),
    duration_ms: z.number().nonnegative(),
    comm: z.string().max(4096),
    argv_redacted: z.string().max(4096).optional().default(""),
    cpu_ms: z.number().nonnegative().optional().default(0),
    peak_rss_mib: z.number().nonnegative().optional().default(0),
    read_mib: z.number().nonnegative().optional().default(0),
    write_mib: z.number().nonnegative().optional().default(0),
    truncated: z.boolean().optional().default(false),
    threads: z.number().nullable().optional().default(null),
  })
  ;

export const GitForensicsSchema = z.object({
  is_repo: z.boolean(),
  is_shallow: z.boolean(),
  commit_count_capped: z.number().nullable().optional().default(null),
  fetch_depth_zero_suspected: z.boolean().optional().default(false),
  checkout_step_ms: z.number().nullable().optional().default(null),
  pack_bytes: z.number().nullable().optional().default(null),
  lfs_bytes: z.number().nullable().optional().default(null),
  has_submodules: z.boolean().optional().default(false),
  tracked_file_count: z.number().nullable().optional().default(null),
});

export const MtimeForensicsSchema = z.object({
  files_sampled: z.number().nonnegative(),
  dominant_window_epoch_s: z.number().nullable().optional().default(null),
  fraction_within_5s: z.number(),
  uniform_reset_detected: z.boolean().optional().default(false),
});

export const CacheDirInfoSchema = z.object({
  path_label: z.string().max(4096),
  kind: z.string().max(4096),
  exists: z.boolean(),
  bytes: z.number().nonnegative(),
  file_count: z.number().nonnegative(),
  truncated: z.boolean().optional().default(false),
});

export const WorkspaceForensicsSchema = z
  .object({
    scanned: z.boolean(),
    scan_duration_ms: z.number().nonnegative().optional().default(0),
    truncated: z.boolean().optional().default(false),
    git: GitForensicsSchema.nullable().optional().default(null),
    mtime: MtimeForensicsSchema.nullable().optional().default(null),
    cache_dirs: z.array(CacheDirInfoSchema).max(20000).optional().default([]),
    stack_tags: z.array(z.string().max(4096)).max(128).optional().default([]),
    tool_cache_versions: z.array(z.string().max(4096)).max(256).optional().default([]),
  })
  ;

export const AmdahlBucketSchema = z
  .object({
    bucket: PhaseBucketSchema,
    label: z.string().max(4096),
    duration_ms: z.number().nonnegative(),
    fraction: z.number(),
    zero_ceiling_speedup: z.number().nullable().optional().default(null),
    step_count: z.number().nonnegative().optional().default(0),
    avg_active_cores: z.number().nonnegative().optional().default(0),
    cpu_core_seconds: z.number().nonnegative().optional().default(0),
    peak_mem_used_mib: z.number().nonnegative().optional().default(0),
    peak_mem_delta_mib: z.number().optional().default(0),
    peak_mem_shmem_mib: z.number().nonnegative().optional().default(0),
    disk_space_delta_mib: z.number().optional().default(0),
    disk_read_mib: z.number().nonnegative().optional().default(0),
    disk_write_mib: z.number().nonnegative().optional().default(0),
    disk_io_ms: z.number().nonnegative().optional().default(0),
    net_rx_mib: z.number().nonnegative().optional().default(0),
    net_tx_mib: z.number().nonnegative().optional().default(0),
  })
  ;

export const AmdahlSummarySchema = z
  .object({
    total_wall_ms: z.number().nonnegative(),
    buckets: z.array(AmdahlBucketSchema).max(20000).optional().default([]),
  })
  ;

export const ToolRollupSchema = z
  .object({
    step_index: z.number().nullable().optional().default(null),
    comm: z.string().max(4096),
    sample_argv: z.string().max(4096).optional().default(""),
    invocations: z.number().nonnegative().optional().default(1),
    total_duration_ms: z.number().nonnegative().optional().default(0),
    total_cpu_ms: z.number().nonnegative().optional().default(0),
    peak_rss_mib: z.number().nonnegative().optional().default(0),
    total_read_mib: z.number().nonnegative().optional().default(0),
    total_write_mib: z.number().nonnegative().optional().default(0),
  })
  ;

export const FailureAutopsySchema = z
  .object({
    failed_steps: z.array(z.string().max(4096)).max(1000).optional().default([]),
    primary_failed_step: z.string().max(4096),
    primary_failed_duration_ms: z.number().nonnegative(),
    likely_cause: z.string().max(4096),
    diagnosis: z.string().max(4096),
    trailing_avg_active_cores: z.number().optional().default(0),
    trailing_peak_mem_mib: z.number().nonnegative().optional().default(0),
    trailing_min_mem_avail_mib: z.number().nonnegative().optional().default(0),
    trailing_peak_swap_mib: z.number().nonnegative().optional().default(0),
    trailing_min_root_avail_mib: z.number().nullable().optional().default(null),
    trailing_psi_mem_full_max_pct: z.number().nullable().optional().default(null),
    kernel_oom_kills: z.number().nullable().optional().default(null),
    cgroup_oom_kills: z.number().nullable().optional().default(null),
  })
  ;

export const FindingSchema = z
  .object({
    id: z.string().max(4096),
    severity: FindingSeveritySchema,
    title: z.string().max(4096),
    summary: z.string().max(4096),
    evidence: z
      .record(z.unknown())
      .refine((r) => Object.keys(r).length <= 256, { message: "Too many entries" })
      .optional()
      .default({}),
    recommendation: z.string().max(4096),
  })
  ;

export const CollectorMetaSchema = z
  .object({
    sample_interval_ms: z.number().positive().optional().default(1000),
    proc_poll_interval_ms: z.number().positive().optional().default(250),
    samples_collected: z.number().nonnegative().optional().default(0),
    samples_dropped: z.number().nonnegative().optional().default(0),
    process_spans_total: z.number().nonnegative().optional().default(0),
    process_spans_capped: z.boolean().optional().default(false),
    sampler_cpu_ms: z.number().nonnegative().optional().default(0),
    sampler_cpu_pct: z.number().nonnegative().optional().default(0),
    sampler_peak_rss_kib: z.number().nonnegative().optional().default(0),
    forensics_ms: z.number().nonnegative().optional().default(0),
    warnings: z.array(z.string().max(4096)).max(1000).optional().default([]),
  })
  ;

export const XrayReportSchema = z
  .object({
    schema_version: z.string().max(4096),
    xray_version: z.string().max(4096).optional().default("unknown"),
    telemetry_level: TelemetryLevelSchema.optional().default("standard"),
    telemetry_groups: z.array(CollectorGroupSchema).max(32).optional().default([]),
    run_context: RunContextSchema,
    hardware: HardwareFingerprintSchema,
    placement: MachinePlacementSchema.nullable().optional().default(null),
    cgroup: CgroupLimitsSchema.nullable().optional().default(null),
    storage: StorageTopologySchema.optional().default({}),
    samples: z.array(Sample1HzSchema).max(20000).optional().default([]),
    steps: z.array(StepSummarySchema).max(20000).optional().default([]),
    process_spans: z.array(ProcessSpanSchema).max(20000).optional().default([]),
    workspace_forensics: WorkspaceForensicsSchema.nullable().optional().default(null),
    amdahl: AmdahlSummarySchema.nullable().optional().default(null),
    tool_rollups: z.array(ToolRollupSchema).max(20000).optional().default([]),
    linker_summary: LinkerSummarySchema.nullable().optional().default(null),
    network_health: NetworkHealthSummarySchema.nullable().optional().default(null),
    tool_traces: ToolTracesSchema.nullable().optional().default(null),
    failure_autopsy: FailureAutopsySchema.nullable().optional().default(null),
    disk_devices: z.array(DiskDevSummarySchema).max(20000).optional().default([]),
    net_interfaces: z.array(NetIfaceSummarySchema).max(20000).optional().default([]),
    annotations: z
      .record(z.string().max(4096))
      .refine((r) => Object.keys(r).length <= 256, { message: "Too many entries" })
      .optional()
      .default({}),
    findings: z.array(FindingSchema).max(20000).optional().default([]),
    collector_meta: CollectorMetaSchema.optional().default({}),
  })
  ;

export type TelemetryLevel = z.infer<typeof TelemetryLevelSchema>;
export type CollectorGroup = z.infer<typeof CollectorGroupSchema>;
export type ActionRefInfo = z.infer<typeof ActionRefInfoSchema>;
export type MachinePlacement = z.infer<typeof MachinePlacementSchema>;
export type CgroupLimits = z.infer<typeof CgroupLimitsSchema>;
export type PassiveRttSample = z.infer<typeof PassiveRttSampleSchema>;
export type NetworkHealthSummary = z.infer<typeof NetworkHealthSummarySchema>;
export type LinkerSummary = z.infer<typeof LinkerSummarySchema>;
export type CompilerCacheStats = z.infer<typeof CompilerCacheStatsSchema>;
export type TurboTraceSummary = z.infer<typeof TurboTraceSummarySchema>;
export type CargoTimingsSummary = z.infer<typeof CargoTimingsSummarySchema>;
export type WarmstashCacheHandoff = z.infer<typeof WarmstashCacheHandoffSchema>;
export type ToolTraces = z.infer<typeof ToolTracesSchema>;
export type StepNameSource = z.infer<typeof StepNameSourceSchema>;
export type DiskTransport = z.infer<typeof DiskTransportSchema>;
export type PhaseBucket = z.infer<typeof PhaseBucketSchema>;
export type BottleneckBadge = z.infer<typeof BottleneckBadgeSchema>;
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;
export type RunContext = z.infer<typeof RunContextSchema>;
export type HardwareFingerprint = z.infer<typeof HardwareFingerprintSchema>;
export type MountInfo = z.infer<typeof MountInfoSchema>;
export type StorageTopology = z.infer<typeof StorageTopologySchema>;
export type DiskDevSample = z.infer<typeof DiskDevSampleSchema>;
export type NetIfaceSample = z.infer<typeof NetIfaceSampleSchema>;
export type DiskDevSummary = z.infer<typeof DiskDevSummarySchema>;
export type NetIfaceSummary = z.infer<typeof NetIfaceSummarySchema>;
export type Sample1Hz = z.infer<typeof Sample1HzSchema>;
export type StepSummary = z.infer<typeof StepSummarySchema>;
export type ProcessSpan = z.infer<typeof ProcessSpanSchema>;
export type WorkspaceForensics = z.infer<typeof WorkspaceForensicsSchema>;
export type AmdahlBucket = z.infer<typeof AmdahlBucketSchema>;
export type AmdahlSummary = z.infer<typeof AmdahlSummarySchema>;
export type ToolRollup = z.infer<typeof ToolRollupSchema>;
export type FailureAutopsy = z.infer<typeof FailureAutopsySchema>;
export type Finding = z.infer<typeof FindingSchema>;
export type CollectorMeta = z.infer<typeof CollectorMetaSchema>;
export type XrayReport = z.infer<typeof XrayReportSchema>;

export interface ReportEnrichment {
  githubJobId?: number;
  runnerGroup?: string | null;
  runnerLabels?: string[];
  queueDurationMs?: number | null;
  jobConclusion?: string | null;
  artifactId?: number;
  artifactName?: string;
}

export interface LoadedReport {
  id: string;
  alias?: string;
  source: string;
  loadedAt: string;
  enrichment?: ReportEnrichment;
  report: XrayReport;
}

export function isLikelyXrayReport(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj["schema_version"] === "string" &&
    obj["run_context"] !== null &&
    typeof obj["run_context"] === "object" &&
    obj["hardware"] !== null &&
    typeof obj["hardware"] === "object"
  );
}

export function parseXrayReport(raw: unknown, label = "report"): XrayReport {
  const result = XrayReportSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid X-Ray report (${label}): ${issues}`);
  }
  return result.data;
}
