# Gestaffelte Überwachung ab 1.2.0

Die Option in der Gerätewache prüft die Geräteverfügbarkeit alle 15 Minuten. Die Geräteanalyse mit Batterie, Messwerten, Lernprofilen und Funkstille sowie die App- und Systemabfragen laufen stündlich. Automation Health liest das vollständige Inventar alle sechs Stunden. Der Minutentakt prüft zusätzlich den letzten Backup-Versuch, dessen Ergebnis und ausgebliebene geplante Sicherungen. Eine laufende Sicherung hat Vorrang. Fällige Arbeiten werden nachgeholt.

Für jeden ausgewählten Kanal fasst Dr. Wau den Erstbestand zusammen. Neue kritische oder hohe Probleme erscheinen nach ihrer Erkennung im nächsten Versand. Die Wiederholungsfrist beträgt 24 beziehungsweise 72 Stunden. Mittlere Probleme erscheinen im Tagesbericht ab 18 Uhr und frühestens nach sieben Tagen erneut. Niedrige Prioritäten erscheinen sonntags ab 18 Uhr im Wochenbericht. Die Kalendergrenzen folgen der mitteleuropäischen Ortszeit. Bei Zustellfehlern bleibt ein Kanal für einen weiteren Versuch vorgemerkt. Entwarnungen setzen einen früheren Versand und einen bestätigten Wiederherstellungsbefund voraus.

Die App speichert Ausführungszähler, Zustellbelege und die jüngsten 196 Beobachtungen lokal. Nach einem Neustart berechnet sie die Fälligkeit aus den gespeicherten Zeitpunkten. Die Stichproben enthalten Heap, Speicherwarnzähler, Prozessstart, Sicherungsstatus und Prüfstände. Bei einer Unterbrechung zwischen Zustellung und Speicherung des Belegs ist eine erneute Zustellung möglich.

Kontakte mit bestätigtem Nutzungsprofil können eine eigene Frist für ausbleibende Kontaktänderungen erhalten. Eine kritische Einstufung fordert eine Prüfung am Sensor. Radioverbindung, Batteriezustand und mechanische Betätigung benötigen jeweils eigene Belege.
