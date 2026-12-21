# Night Janitor morning report - 2026-12-20

Good morning! Night Janitor fixed 487 issues over 6 h 44 min and left 114 pull requests ready for your review, with none needing you. The run stopped at the 150-PR safety cap at 01:21 IST, so the 818 skipped issues are queued for the next night, and the 335 refusals were safety-guard decisions, which is expected. Nothing crashed or timed out, the total cost was $1.73, and the night finished with no problems.

## Headline

**Fixed 487 issue(s)** in 114 PR(s) (114 ready for review), 2 of them after SonarQube feedback. 335 declined by safety guards, 818 queued for the next night. The run stopped at the 150-PR safety cap at 01:21 IST.

## Highlights

- SonarQube follow-up: PR #70 got 2 extra fix(es) over 1 round(s).
- Guard catch: assert/fail guard on test files stopped 51 unwanted change(s).
- Guard catch: comment-only guard for the reserve phase stopped 282 unwanted change(s).
- Guard catch: line window (change too far from the issue line) stopped 1 unwanted change(s).
- Guard catch: Tirion said NOT_PRESENT but changed files stopped 1 unwanted change(s).

## Headline numbers

| | |
|---|---|
| Night (noon to noon UTC) | 2026-12-20 |
| First / last logged event | 2026-12-20 13:07 UTC / 2026-12-20 19:51 UTC |
| Unattended duration | 6 h 44 min |
| Issues fixed | 487 |
| Declined by safety guards | 335 |
| Already resolved | 3 |
| Queued for next night | 818 |
| Stop reason | stopped at the 150-PR safety cap at 01:21 IST |
| Fixed after SonarQube feedback | 2 |
| Fixed by phase (main / test / reserve) | 108 / 357 / 22 |
| PRs ready for review | 114 |
| PRs that need you | 0 |
| Omega resumes / crashes | 0 / 0 |
| Window closed | no |
| Fixer cost | $1.73 |

## Needs you

### Draft PRs that need a look (0)
None.

### Ready for review (114)
- [#115](https://github.com/rish7mish/joda-time/pull/115) `reserve:src/test/java/org/joda/time/TestBaseSingleFieldPeriod.java`
- [#116](https://github.com/rish7mish/joda-time/pull/116) `reserve:src/test/java/org/joda/time/TestDateTimeFieldType.java`
- [#117](https://github.com/rish7mish/joda-time/pull/117) `reserve:src/test/java/org/joda/time/TestDateTimeUtils.java`
- [#118](https://github.com/rish7mish/joda-time/pull/118) `reserve:src/test/java/org/joda/time/TestDateTimeZone.java`
- [#119](https://github.com/rish7mish/joda-time/pull/119) `reserve:src/test/java/org/joda/time/TestDateTimeZoneCutover.java`
- [#120](https://github.com/rish7mish/joda-time/pull/120) `reserve:src/test/java/org/joda/time/TestDateTime_Basics.java`
- [#121](https://github.com/rish7mish/joda-time/pull/121) `reserve:src/test/java/org/joda/time/TestDays.java`
- [#122](https://github.com/rish7mish/joda-time/pull/122) `reserve:src/test/java/org/joda/time/TestDurationField.java`
- [#123](https://github.com/rish7mish/joda-time/pull/123) `reserve:src/test/java/org/joda/time/TestDurationFieldType.java`
- [#124](https://github.com/rish7mish/joda-time/pull/124) `reserve:src/test/java/org/joda/time/TestHours.java`
- [#8](https://github.com/rish7mish/joda-time/pull/8) `src/main/java/org/joda/time/LocalDate.java`
- [#14](https://github.com/rish7mish/joda-time/pull/14) `src/main/java/org/joda/time/LocalDateTime.java`
- [#15](https://github.com/rish7mish/joda-time/pull/15) `src/main/java/org/joda/time/LocalTime.java`
- [#16](https://github.com/rish7mish/joda-time/pull/16) `src/main/java/org/joda/time/MonthDay.java`
- [#17](https://github.com/rish7mish/joda-time/pull/17) `src/main/java/org/joda/time/MutableDateTime.java`
- [#18](https://github.com/rish7mish/joda-time/pull/18) `src/main/java/org/joda/time/Partial.java`
- [#19](https://github.com/rish7mish/joda-time/pull/19) `src/main/java/org/joda/time/Period.java`
- [#20](https://github.com/rish7mish/joda-time/pull/20) `src/main/java/org/joda/time/PeriodType.java`
- [#21](https://github.com/rish7mish/joda-time/pull/21) `src/main/java/org/joda/time/ReadableDuration.java`
- [#22](https://github.com/rish7mish/joda-time/pull/22) `src/main/java/org/joda/time/ReadableInstant.java`
- [#23](https://github.com/rish7mish/joda-time/pull/23) `src/main/java/org/joda/time/ReadablePartial.java`
- [#24](https://github.com/rish7mish/joda-time/pull/24) `src/main/java/org/joda/time/TimeOfDay.java`
- [#25](https://github.com/rish7mish/joda-time/pull/25) `src/main/java/org/joda/time/YearMonth.java`
- [#26](https://github.com/rish7mish/joda-time/pull/26) `src/main/java/org/joda/time/YearMonthDay.java`
- [#27](https://github.com/rish7mish/joda-time/pull/27) `src/main/java/org/joda/time/base/AbstractDuration.java`
- [#28](https://github.com/rish7mish/joda-time/pull/28) `src/main/java/org/joda/time/base/AbstractInstant.java`
- [#29](https://github.com/rish7mish/joda-time/pull/29) `src/main/java/org/joda/time/base/AbstractInterval.java`
- [#30](https://github.com/rish7mish/joda-time/pull/30) `src/main/java/org/joda/time/base/AbstractPartial.java`
- [#31](https://github.com/rish7mish/joda-time/pull/31) `src/main/java/org/joda/time/base/AbstractPeriod.java`
- [#32](https://github.com/rish7mish/joda-time/pull/32) `src/main/java/org/joda/time/base/BasePartial.java`
- [#33](https://github.com/rish7mish/joda-time/pull/33) `src/main/java/org/joda/time/base/BasePeriod.java`
- [#34](https://github.com/rish7mish/joda-time/pull/34) `src/main/java/org/joda/time/base/BaseSingleFieldPeriod.java`
- [#35](https://github.com/rish7mish/joda-time/pull/35) `src/main/java/org/joda/time/chrono/AssembledChronology.java`
- [#36](https://github.com/rish7mish/joda-time/pull/36) `src/main/java/org/joda/time/chrono/BasicFixedMonthChronology.java`
- [#37](https://github.com/rish7mish/joda-time/pull/37) `src/main/java/org/joda/time/chrono/BasicSingleEraDateTimeField.java`
- [#38](https://github.com/rish7mish/joda-time/pull/38) `src/main/java/org/joda/time/chrono/CopticChronology.java`
- [#39](https://github.com/rish7mish/joda-time/pull/39) `src/main/java/org/joda/time/chrono/EthiopicChronology.java`
- [#40](https://github.com/rish7mish/joda-time/pull/40) `src/main/java/org/joda/time/chrono/GJChronology.java`
- [#41](https://github.com/rish7mish/joda-time/pull/41) `src/main/java/org/joda/time/chrono/IslamicChronology.java`
- [#42](https://github.com/rish7mish/joda-time/pull/42) `src/main/java/org/joda/time/chrono/JulianChronology.java`
- [#43](https://github.com/rish7mish/joda-time/pull/43) `src/main/java/org/joda/time/chrono/LenientChronology.java`
- [#44](https://github.com/rish7mish/joda-time/pull/44) `src/main/java/org/joda/time/chrono/LimitChronology.java`
- [#45](https://github.com/rish7mish/joda-time/pull/45) `src/main/java/org/joda/time/chrono/StrictChronology.java`
- [#46](https://github.com/rish7mish/joda-time/pull/46) `src/main/java/org/joda/time/chrono/ZonedChronology.java`
- [#47](https://github.com/rish7mish/joda-time/pull/47) `src/main/java/org/joda/time/convert/ConverterSet.java`
- [#48](https://github.com/rish7mish/joda-time/pull/48) `src/main/java/org/joda/time/field/AbstractPartialFieldProperty.java`
- [#49](https://github.com/rish7mish/joda-time/pull/49) `src/main/java/org/joda/time/field/AbstractReadableInstantFieldProperty.java`
- [#50](https://github.com/rish7mish/joda-time/pull/50) `src/main/java/org/joda/time/format/DateTimeFormat.java`
- [#51](https://github.com/rish7mish/joda-time/pull/51) `src/main/java/org/joda/time/format/DateTimeFormatter.java`
- [#52](https://github.com/rish7mish/joda-time/pull/52) `src/main/java/org/joda/time/format/DateTimeFormatterBuilder.java`
- [#53](https://github.com/rish7mish/joda-time/pull/53) `src/main/java/org/joda/time/format/DateTimeParserBucket.java`
- [#54](https://github.com/rish7mish/joda-time/pull/54) `src/main/java/org/joda/time/format/ISODateTimeFormat.java`
- [#1](https://github.com/rish7mish/joda-time/pull/1) `src/main/java/org/joda/time/format/PeriodFormatterBuilder.java`
- [#55](https://github.com/rish7mish/joda-time/pull/55) `src/main/java/org/joda/time/tz/DateTimeZoneBuilder.java`
- [#56](https://github.com/rish7mish/joda-time/pull/56) `src/main/java/org/joda/time/tz/ZoneInfoCompiler.java`
- [#9](https://github.com/rish7mish/joda-time/pull/9) `src/test/java/org/joda/time/TestAbstractPartial.java`
- [#57](https://github.com/rish7mish/joda-time/pull/57) `src/test/java/org/joda/time/TestDateMidnight_Basics.java`
- [#58](https://github.com/rish7mish/joda-time/pull/58) `src/test/java/org/joda/time/TestDateMidnight_Properties.java`
- [#59](https://github.com/rish7mish/joda-time/pull/59) `src/test/java/org/joda/time/TestDateTimeComparator.java`
- [#60](https://github.com/rish7mish/joda-time/pull/60) `src/test/java/org/joda/time/TestDateTimeFieldType.java`
- [#61](https://github.com/rish7mish/joda-time/pull/61) `src/test/java/org/joda/time/TestDateTimeUtils.java`
- [#62](https://github.com/rish7mish/joda-time/pull/62) `src/test/java/org/joda/time/TestDateTimeZone.java`
- [#63](https://github.com/rish7mish/joda-time/pull/63) `src/test/java/org/joda/time/TestDateTimeZoneCutover.java`
- [#64](https://github.com/rish7mish/joda-time/pull/64) `src/test/java/org/joda/time/TestDateTime_Properties.java`
- [#65](https://github.com/rish7mish/joda-time/pull/65) `src/test/java/org/joda/time/TestDurationField.java`
- [#66](https://github.com/rish7mish/joda-time/pull/66) `src/test/java/org/joda/time/TestDurationFieldType.java`
- [#67](https://github.com/rish7mish/joda-time/pull/67) `src/test/java/org/joda/time/TestInterval_Constructors.java`
- [#68](https://github.com/rish7mish/joda-time/pull/68) `src/test/java/org/joda/time/TestLocalDateTime_Basics.java`
- [#69](https://github.com/rish7mish/joda-time/pull/69) `src/test/java/org/joda/time/TestLocalDateTime_Constructors.java`
- [#70](https://github.com/rish7mish/joda-time/pull/70) `src/test/java/org/joda/time/TestLocalDate_Basics.java`
- [#71](https://github.com/rish7mish/joda-time/pull/71) `src/test/java/org/joda/time/TestLocalDate_Constructors.java`
- [#72](https://github.com/rish7mish/joda-time/pull/72) `src/test/java/org/joda/time/TestLocalTime_Basics.java`
- [#73](https://github.com/rish7mish/joda-time/pull/73) `src/test/java/org/joda/time/TestLocalTime_Constructors.java`
- [#74](https://github.com/rish7mish/joda-time/pull/74) `src/test/java/org/joda/time/TestMonthDay_Basics.java`
- [#75](https://github.com/rish7mish/joda-time/pull/75) `src/test/java/org/joda/time/TestMonthDay_Constructors.java`
- [#76](https://github.com/rish7mish/joda-time/pull/76) `src/test/java/org/joda/time/TestMutableDateTime_Properties.java`
- [#77](https://github.com/rish7mish/joda-time/pull/77) `src/test/java/org/joda/time/TestPartial_Constructors.java`
- [#78](https://github.com/rish7mish/joda-time/pull/78) `src/test/java/org/joda/time/TestPartial_Properties.java`
- [#79](https://github.com/rish7mish/joda-time/pull/79) `src/test/java/org/joda/time/TestPeriodType.java`
- [#80](https://github.com/rish7mish/joda-time/pull/80) `src/test/java/org/joda/time/TestPeriod_Basics.java`
- [#81](https://github.com/rish7mish/joda-time/pull/81) `src/test/java/org/joda/time/TestPeriod_Constructors.java`
- [#82](https://github.com/rish7mish/joda-time/pull/82) `src/test/java/org/joda/time/TestSerialization.java`
- [#83](https://github.com/rish7mish/joda-time/pull/83) `src/test/java/org/joda/time/TestTimeOfDay_Basics.java`
- [#84](https://github.com/rish7mish/joda-time/pull/84) `src/test/java/org/joda/time/TestTimeOfDay_Constructors.java`
- [#85](https://github.com/rish7mish/joda-time/pull/85) `src/test/java/org/joda/time/TestYearMonthDay_Basics.java`
- [#86](https://github.com/rish7mish/joda-time/pull/86) `src/test/java/org/joda/time/TestYearMonthDay_Constructors.java`
- [#87](https://github.com/rish7mish/joda-time/pull/87) `src/test/java/org/joda/time/TestYearMonth_Basics.java`
- [#88](https://github.com/rish7mish/joda-time/pull/88) `src/test/java/org/joda/time/TestYearMonth_Constructors.java`
- [#89](https://github.com/rish7mish/joda-time/pull/89) `src/test/java/org/joda/time/chrono/TestGJChronology.java`
- [#90](https://github.com/rish7mish/joda-time/pull/90) `src/test/java/org/joda/time/convert/TestCalendarConverter.java`
- [#91](https://github.com/rish7mish/joda-time/pull/91) `src/test/java/org/joda/time/convert/TestConverterManager.java`
- [#92](https://github.com/rish7mish/joda-time/pull/92) `src/test/java/org/joda/time/convert/TestConverterSet.java`
- [#93](https://github.com/rish7mish/joda-time/pull/93) `src/test/java/org/joda/time/convert/TestDateConverter.java`
- [#94](https://github.com/rish7mish/joda-time/pull/94) `src/test/java/org/joda/time/convert/TestLongConverter.java`
- [#95](https://github.com/rish7mish/joda-time/pull/95) `src/test/java/org/joda/time/convert/TestNullConverter.java`
- [#96](https://github.com/rish7mish/joda-time/pull/96) `src/test/java/org/joda/time/convert/TestReadableDurationConverter.java`
- [#97](https://github.com/rish7mish/joda-time/pull/97) `src/test/java/org/joda/time/convert/TestReadableInstantConverter.java`
- [#98](https://github.com/rish7mish/joda-time/pull/98) `src/test/java/org/joda/time/convert/TestReadableIntervalConverter.java`
- [#99](https://github.com/rish7mish/joda-time/pull/99) `src/test/java/org/joda/time/convert/TestReadablePartialConverter.java`
- [#100](https://github.com/rish7mish/joda-time/pull/100) `src/test/java/org/joda/time/convert/TestReadablePeriodConverter.java`
- [#101](https://github.com/rish7mish/joda-time/pull/101) `src/test/java/org/joda/time/convert/TestStringConverter.java`
- [#102](https://github.com/rish7mish/joda-time/pull/102) `src/test/java/org/joda/time/field/TestBaseDateTimeField.java`
- [#103](https://github.com/rish7mish/joda-time/pull/103) `src/test/java/org/joda/time/field/TestOffsetDateTimeField.java`
- [#104](https://github.com/rish7mish/joda-time/pull/104) `src/test/java/org/joda/time/field/TestPreciseDateTimeField.java`
- [#105](https://github.com/rish7mish/joda-time/pull/105) `src/test/java/org/joda/time/field/TestPreciseDurationDateTimeField.java`
- [#106](https://github.com/rish7mish/joda-time/pull/106) `src/test/java/org/joda/time/format/TestDateTimeFormatStyle.java`
- [#107](https://github.com/rish7mish/joda-time/pull/107) `src/test/java/org/joda/time/format/TestDateTimeFormatter.java`
- [#108](https://github.com/rish7mish/joda-time/pull/108) `src/test/java/org/joda/time/format/TestDateTimeFormatterBuilder.java`
- [#109](https://github.com/rish7mish/joda-time/pull/109) `src/test/java/org/joda/time/format/TestISODateTimeFormat_Fields.java`
- [#110](https://github.com/rish7mish/joda-time/pull/110) `src/test/java/org/joda/time/format/TestPeriodFormatter.java`
- [#111](https://github.com/rish7mish/joda-time/pull/111) `src/test/java/org/joda/time/format/TestPeriodFormatterBuilder.java`
- [#112](https://github.com/rish7mish/joda-time/pull/112) `src/test/java/org/joda/time/tz/TestCachedDateTimeZone.java`
- [#113](https://github.com/rish7mish/joda-time/pull/113) `src/test/java/org/joda/time/tz/TestFixedDateTimeZone.java`
- [#114](https://github.com/rish7mish/joda-time/pull/114) `src/test/java/org/joda/time/tz/TestUTCProvider.java`

## Needs attention

Nothing: no needs-you units, no crashes and no timeouts were logged.

### Needs-you units (0)
None.

### Crashes and resumes (0)
None.

### Timeouts (0)
None.

### Stopped early or not started (67)
- Stopped early: max-prs at 2026-12-20 19:51:24 UTC, 66 units not started
- unit `reserve:src/test/java/org/joda/time/TestLocalTime_Basics.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestLocalTime_Constructors.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestLocalTime_Properties.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestMinutes.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestMonthDay_Basics.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestMonthDay_Constructors.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestMonthDay_Properties.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestMonths.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestMutableDateTime_Adds.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestMutableDateTime_Basics.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestMutableDateTime_Constructors.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestMutableDateTime_Sets.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestMutableInterval_Constructors.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestMutableInterval_Updates.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestMutablePeriod_Constructors.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestMutablePeriod_Updates.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestPartial_Basics.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestPartial_Match.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestPartial_Properties.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestPeriod_Basics.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestPeriod_Constructors.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestSeconds.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestStringConvert.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestTimeOfDay_Basics.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestTimeOfDay_Constructors.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestTimeOfDay_Properties.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestWeeks.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestYearMonthDay_Basics.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestYearMonthDay_Constructors.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestYearMonthDay_Properties.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestYearMonth_Basics.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestYearMonth_Constructors.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestYearMonth_Properties.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/TestYears.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/chrono/TestBuddhistChronology.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/chrono/TestCopticChronology.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/chrono/TestEthiopicChronology.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/chrono/TestGJChronology.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/chrono/TestGJDate.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/chrono/TestGregorianChronology.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/chrono/TestISOChronology.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/chrono/TestIslamicChronology.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/chrono/TestJulianChronology.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/chrono/TestLenientChronology.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/convert/MockUnknownCalendar.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/convert/MockUnknownTimeZone.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/convert/TestConverterManager.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/convert/TestConverterSet.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/convert/TestReadablePartialConverter.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/convert/TestStringConverter.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/field/TestBaseDateTimeField.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/field/TestFieldUtils.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/field/TestMillisDurationField.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/field/TestOffsetDateTimeField.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/field/TestPreciseDateTimeField.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/field/TestPreciseDurationDateTimeField.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/field/TestPreciseDurationField.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/field/TestScaledDurationField.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/format/TestDateTimeFormat.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/format/TestDateTimeFormatStyle.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/format/TestDateTimeFormatter.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/format/TestDateTimeFormatterBuilder.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/format/TestISODateTimeFormat_Fields.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/format/TestISOPeriodFormatParsing.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/format/TestPeriodFormatter.java` not worked on: stopped
- unit `reserve:src/test/java/org/joda/time/format/TestPeriodFormatterBuilder.java` not worked on: stopped

## Declined by safety guards (335)

- assert/fail guard on test files: 51
- comment-only guard for the reserve phase: 282
- line window (change too far from the issue line): 1
- Tirion said NOT_PRESENT but changed files: 1

### Reasons
- 282 x reserve rule java:SN: only added comment lines are allowed, but a line was removed or changed (line N)
- 22 x test file: removed line N contains "expect"
- 16 x test file: removed line N contains "fail("
- 13 x test file: removed line N contains "assert"
- 1 x line 274 is outside +/-6 of issue line 267
- 1 x tirion said NOT_PRESENT but changed files

## Per-rule table

| Rule | Phase | Fixed | Declined | Already resolved | Queued for next night |
|---|---|---:|---:|---:|---:|
| java:S1066 | main | 18 | 0 | 0 | 0 |
| java:S108 | reserve | 1 | 282 | 0 | 775 |
| java:S1125 | main | 48 | 0 | 1 | 0 |
| java:S1130 | test | 176 | 0 | 0 | 0 |
| java:S1186 | reserve | 21 | 0 | 0 | 43 |
| java:S125 | main | 15 | 0 | 0 | 0 |
| java:S125 | test | 38 | 34 | 2 | 0 |
| java:S1905 | main | 22 | 0 | 0 | 0 |
| java:S9439 | main | 5 | 0 | 0 | 0 |
| java:S9439 | test | 143 | 19 | 0 | 0 |
| **Total** | | 487 | 335 | 3 | 818 |

_Queued for next night = issues still pending in `queue.json` when this report was generated._

## Timeline

- 2026-12-20 13:07:29 UTC: First logged event
- 2026-12-20 13:07:29 UTC: Phase start: main
- 2026-12-20 14:44:52 UTC: Phase start: test
- 2026-12-20 18:20:38 UTC: Phase start: reserve
- 2026-12-20 19:51:24 UTC: Stopped (max-prs)
- 2026-12-20 19:51:24 UTC: Last logged event

## Cost

- Fixer spend from the run log: $1.73 over 825 Tirion attempt(s).
- 1 attempt(s) printed no readable cost; they are not in the total above, so the real spend may be higher.
- Report intro: intro cost not reported.
- Cost counter in `fixer.json` (what the cost cap sees; includes rehearsals and the report intro): $1.73.
