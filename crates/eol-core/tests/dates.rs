use eol_core::dates::{days_between, format_iso, iso_timestamp, parse_timestamp};

#[test]
fn iso_timestamps_round_trip() {
    const T0: i64 = 1_767_225_600_000; // 2026-01-01T00:00:00Z
    assert_eq!(iso_timestamp(T0), "2026-01-01T00:00:00.000Z");
    assert_eq!(iso_timestamp(T0 + 123), "2026-01-01T00:00:00.123Z");
    assert_eq!(iso_timestamp(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(iso_timestamp(951_782_400_000), "2000-02-29T00:00:00.000Z");
    assert_eq!(iso_timestamp(-1), "1969-12-31T23:59:59.999Z");
    for t in [0, T0, T0 + 86_399_999, 951_782_400_000, -1] {
        assert_eq!(parse_timestamp(&iso_timestamp(t)), Some(t));
    }
}

#[test]
fn parse_timestamp_accepts_rfc3339_only() {
    let t0 = Some(1_767_225_600_000);
    assert_eq!(parse_timestamp("2026-01-01T00:00:00Z"), t0);
    assert_eq!(
        parse_timestamp("2026-01-01T00:00:00.5Z"),
        t0.map(|t| t + 500)
    );
    assert_eq!(
        parse_timestamp("2026-01-01T00:00:00.1239Z"),
        t0.map(|t| t + 123)
    );
    assert_eq!(parse_timestamp("2026-01-01T02:00:00+02:00"), t0);
    assert_eq!(parse_timestamp("2025-12-31T23:00:00-01:00"), t0);
    for bad in [
        "nope",
        "",
        "2026-01-01",
        "2026-01-01T00:00:00",
        "2026-01-01T24:00:00Z",
        "2026-02-30T00:00:00Z",
        "2026-01-01T00:00:00.Z",
        "2026-01-01T00:00:00+0200",
    ] {
        assert_eq!(parse_timestamp(bad), None, "{bad}");
    }
}

#[test]
fn today_iso_formats_local_calendar_fields() {
    assert_eq!(format_iso(2026, 10, 18), "2026-10-18");
    assert_eq!(format_iso(5, 1, 2), "0005-01-02");
}

#[test]
fn days_between_counts_calendar_days() {
    assert_eq!(days_between("2026-10-19", "2026-11-12"), Some(24));
    assert_eq!(days_between("2026-10-19", "2026-10-19"), Some(0));
    assert_eq!(days_between("2026-10-19", "2026-10-01"), Some(-18));
}

#[test]
fn days_between_handles_leap_years_and_garbage() {
    assert_eq!(days_between("2024-02-28", "2024-03-01"), Some(2));
    assert_eq!(days_between("2023-02-28", "2023-03-01"), Some(1));
    assert_eq!(days_between("nope", "2023-03-01"), None);
}
