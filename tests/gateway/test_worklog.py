

def test_work_records_list_and_detail(gateway) -> None:
    client = gateway.client()
    assert client.login()[0] == 200
    # 测试工作区无工作记录目录时返回空列表。
    status, payload, _ = client.request("GET", "/api/work-records")
    assert status == 200
    assert isinstance(payload["records"], list)


def test_work_record_detail_404_for_missing(gateway) -> None:
    client = gateway.client()
    client.login()
    status, payload, _ = client.request("GET", "/api/work-records/wr-nonexistent")
    assert status == 404
    assert payload["error"]["code"] == "NOT_FOUND"


def test_work_record_detail_rejects_bad_id_shape(gateway) -> None:
    client = gateway.client()
    client.login()
    # 非法 id 形状 → 路由不匹配（404）；穿越尝试同样无法触达文件层。
    status, _, _ = client.request("GET", "/api/work-records/%2E%2E%2Fsecrets")
    assert status == 404


def test_work_records_parse_real_shape_files(tmp_path, fake) -> None:
    # 用与真实记录一致的 frontmatter 形状验证解析兼容性。
    from omnidesk_engine.gateway_worklog import list_work_records, read_work_record
    work = tmp_path / "workspace"
    records_dir = work / "工作记录"
    records_dir.mkdir(parents=True)
    sample = "---\n"
    sample += "schema: \"omnidesk.worklog-record.v1\"\n"
    sample += "id: \"wr-test-1\"\n"
    sample += "title: \"测试记录\"\n"
    sample += "record_date: \"2026-12-05\"\n"
    sample += "created_at: \"2026-12-05T00:00:00Z\"\n"
    sample += "updated_at: \"2026-12-05T01:00:00Z\"\n"
    sample += "category: null\n"
    sample += "tags: []\n"
    sample += "source: null\n"
    sample += "destination: null\n"
    sample += "ai_analysis_status: \"unanalyzed\"\n"
    sample += "linked_task_ids: []\n"
    sample += "draft: false\n"
    sample += "---\n\n正文内容。\n"
    (records_dir / "wr-test-1.md").write_text(sample, encoding="utf-8")
    data = list_work_records(str(work))
    items = data["records"]
    assert len(items) == 1
    assert items[0]["id"] == "wr-test-1"
    assert items[0]["body"] == "正文内容。"
    assert data["broken"] == 0
    record = read_work_record(str(work), "wr-test-1")
    assert record["title"] == "测试记录"


def test_work_records_readonly_no_write_path(tmp_path, fake) -> None:
    # Stage 1 升级：写路径收敛到 create/update/delete 三个受控函数
    # （全部走原子写 + 乐观锁 + 软删），不再要求模块零写函数。
    import omnidesk_engine.gateway_worklog as wl
    # Stage 1 升级：写路径收敛到 create/update/delete 三个受控函数，
    # 全部走 gateway_fs 原子写 + 乐观锁 + 软删；内部渲染/追加函数保持私有。
    private = [name for name in dir(wl) if name.startswith("_")]
    assert any(name.startswith("_render") for name in private)
    assert any(name.startswith("_append") for name in private)
