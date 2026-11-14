use eol_core::dates::{days_between, format_iso};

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
