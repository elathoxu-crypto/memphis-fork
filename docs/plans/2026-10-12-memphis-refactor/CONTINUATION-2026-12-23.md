# Kontynuacja Memphis z 23 grudnia 2026

Punktem odniesienia jest lokalne `feat/native-brave-search`, HEAD
`7a5f7512b7391e5f07351da79bd16656b55df604`. Stan źródeł zawierał dziewięć
zmienionych plików oraz sześć nowych plików S4 w scripts i src/infra/backup.
Indeks bez zmian względem HEAD. Autorstwa niedokończonych plików nie ustalono.
Przed pracą nie było widocznego konkurencyjnego procesu ani blokady Git.
Kod i testy prowadzi Codex z osobnymi zakresami dla pakietu poświadczeń,
harmonogramu i regresji. Niezależny odbiór pozostaje do przydzielenia.
Nie sprawdzamy instalacji operatora, historycznych kopii ani usług sieciowych.

## Stan przed zmianami

| Zakres | Co potwierdzają źródła i co trzeba jeszcze zmierzyć                                                                                                                                                                                                                                                  |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S0     | Handoff i postmortem izolacji z 15 października dokumentują naprawę. Brak bieżącego pomiaru hosta.                                                                                                                                                                                                   |
| S1     | SPRINTS zaznacza 1–6 i 8. Rewizja historycznych testów 1577714c poprzedza obecną. S1.7 pozostaje otwarte. Inwentaryzację z 18 października trzeba porównać z późniejszymi zmianami obsługi błędów, zwłaszcza błędami asynchronicznymi, nagłówkami i audytem. V01–04 i V11 wymagają wspólnej rewizji. |
| S2     | Manifest, kontrola operatora i sesje tier 3 są w kodzie. Zapisy S2-A/B/C mówią o samoprzeglądzie. Sprawdzić generatory, odmowy i cofnięcie uprawnień między procesami w V05.                                                                                                                         |
| S3     | 48f21202 i 8b4c685d wprowadzają diagnostykę i transporty. Samoprzegląd z 22 grudnia. Powtórzyć bezpieczne testy DTO, limitów i anulowania. Niezależna ocena V03–07 pozostaje otwarta.                                                                                                                |
| S4.1–2 | Istnieją dwa formaty, wspólne wykluczenia i kod prywatnego pakietu. Statyczna lista możliwości deklaruje też nieobecne dane. Sprawdzić eksport, odzyskanie klucza i tożsamość z niezależnym fixture.                                                                                                 |
| S4.3–4 | SQLite backup API i częściowy drill już istnieją. Runner opublikował syntetyczny blok z nieprawidłowym hashem, wskazując zero sprawdzonych łańcuchów i udany drill. Restore ufał mapowaniu bazy z archiwum. Potrzebna wspólna kontrola przed publikacją i zmianą celu.                               |
| S4.5–6 | Zmiana scheduler.ts dodaje odzyskiwanie lease, lecz samo running nie odróżnia ponowienia od starej próby. Runner wykonał się mimo włączonego zadania builtin. Sprawdzić także stan trwały po awarii i nieznany lastStatus.                                                                           |
| S4.7   | Dwie selekcje retencji ufają częściowym metadanym. Prefiks tagu runnera może objąć cudze archiwum. Chronić zestawy i kopie operatora również przy uszkodzonym nowszym wpisie.                                                                                                                        |

## Kolejność i kryterium przerwania

1. V08. Porównać faktyczną zawartość obu formatów z manifestem, zweryfikować
   ścieżki, uprawnienia, WAL, indeksy i łańcuchy w prywatnym katalogu.
   Błąd zatrzymuje publikację albo zamianę danych. Zachować stare kopie.
2. V08. Przejść przez skompilowany bin/memphis.js w tymczasowej instalacji
   oraz osobny runner. Użyć syntetycznego operatora, v2, DID i klucza zewnętrznego.
   Wymusić uszkodzenia, pomylenie par, awarię zapisu i brak dostępu do sieci.
3. V09. Potwierdzić jedną władzę harmonogramu, zapis przed uruchomieniem,
   restart, błąd, świeżość i retencję różnych klas. Nie odtwarzać
   automatycznie operacji o nieznanym skutku.
4. Powtórzyć regresje S1–3. Wyniki i ograniczenia dopisać do EXECUTION,
   VALIDATION i SPRINTS. Przed wdrożeniem wymagane osobne review i decyzja
   operatora. Wycofanie lokalne obejmuje tylko zaakceptowany przyrost kodu,
   z zachowaniem zastanego diffu, indeksu, danych i wszystkich starych kopii.

## Następne etapy

| Etap        | Pierwszy test i zależności                                                                                                                                                                |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S5 po S3/S4 | V10. Ten sam katalog z danymi przez doctor-v2, HTTP health, readiness i natywny snapshot. Porównać wiek ostatniej próby, sukces, pokrycie, brak płatnej sondy oraz opcjonalne integracje. |
| S6 po S2    | V12–13. W context.rs i chat.rs zmierzyć bazę tokenów na zanonimizowanej rozmowie, zachować pary narzędzi i cel po restarcie, sprawdzić anulowanie i dziesięć cykli PTY.                   |
| S7 po S4    | V11/V14. Rozszerzyć chain-format-compat i testy współbieżności o przerwanie zapisu, odbudowę projekcji oraz polskie rekordy. Zachować źródłowe bloki i porównać identyfikatory.           |
| S8 po S5/S7 | V15. Na izolowanym Omarchy przejść instalację, ponowienie, aktualizację, rollback, start po reboot i odinstalowanie z zachowaniem danych i innych agentów.                                |
| S9 po S6/S8 | Związać wersję pakietu, binariów, instrukcji i raportów V01–15. W osobno autoryzowanym oknie potwierdzić provider, pełny cykl kopii i restart.                                            |
