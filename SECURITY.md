# Сигурност

[English version below](#security-policy)

Моля, **не описвайте уязвимост в публичен issue, pull request или коментар**. Докладвайте я насаме, по
реда по-долу.

## Къде се докладва

| какво                                                                                           | къде                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| уязвимост или инцидент със сигурността                                                          | GOVCERT, официалният канал за киберсигурност: [cert@govcert.bg](mailto:cert@govcert.bg) или [формата за контакт](https://www.govcert.bg/contact-us/) |
| сигнал, който съдържа лични данни, ваши или чужди, включително искане за поправка или изтриване | само [contact@midt.government.bg](mailto:contact@midt.government.bg), **не** в публичен issue                                                        |
| грешка в данните, достъпност или въпрос за сайта, без лични данни                               | [contact@midt.government.bg](mailto:contact@midt.government.bg) или [issue по шаблон](https://github.com/midt-bg/sigma/issues/new/choose)            |

Можете да пишете на български или на английски. Нищо в този проект не препраща сигнала вместо вас:
изпращате го вие. Редът на GOVCERT важи само за сигналите за киберсигурност; останалите ги получава екипът
на общия контакт. Проектът не обявява срок за отговор.

## Какво да напишете

- че сигналът е за СИГМА, с адреса на страницата или файла и реда в кода;
- какъв е проблемът и до какво води;
- най-кратките стъпки, с които се вижда, и кога сте го видели;
- как да се свържем с вас, ако желаете.

Ако сте попаднали на чужди лични данни или на достъп, който не би трябвало да имате, спрете дотам,
опишете какво сте видели и не прилагайте самите данни.

## Обхват

- сайтът <https://sigma.midt.bg>, заедно с CSV и JSON адресите му;
- кодът в това хранилище: сайтът (`apps/web`), обновяването на данните (`apps/etl`), споделените пакети,
  скриптовете и работните процеси.

Данните за обществените поръчки са публични по замисъл. Че могат да се прочетат или изтеглят, не е
уязвимост.

## Извън обхвата

Тези системи не са част от СИГМА. Проектът само чете публикуваното от тях и **не дава право да се
изпробват**:

- националните регистри и източниците на данни: ЦАИС ЕОП и регистърът на обществените поръчки (АОП),
  Търговският регистър, регистърът на декларациите, системите на НАП и другите външни източници;
- останалите сайтове и услуги на министерството, включително другите адреси под `midt.bg`;
- платформите, върху които работи проектът (Cloudflare, GitHub). За тях има собствени канали.

## Какво не се прави

- натоварване или прекъсване на услугата, масово автоматизирано сканиране, заобикаляне на ограниченията
  на честотата;
- четене на чужди или непублични данни, промяна или изтриване на данни, оставяне на достъп за после;
- използване на намерени тайни, ключове или пароли, дори само за да се провери дали работят;
- фишинг, измама или натиск върху служители и потребители, физически достъп;
- публикуване на подробности, преди проблемът да е отстранен.

Изпробвайте върху собствено копие: проектът се пуска локално с примерни данни (вижте
[README](README.md)). Този текст не дава разрешение за действия, които законът забранява.

---

# Security policy

Please **do not describe a vulnerability in a public issue, pull request or comment**. Report it
privately, as set out below.

## Where to report

| what                                                                                                      | where                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| a vulnerability or a security incident                                                                    | GOVCERT, the official cybersecurity channel: [cert@govcert.bg](mailto:cert@govcert.bg) or the [contact page](https://www.govcert.bg/contact-us/)  |
| a report that contains personal data, yours or anyone else's, including a request to correct or delete it | only [contact@midt.government.bg](mailto:contact@midt.government.bg), **not** a public issue                                                      |
| an error in the data, accessibility or a question about the site, without personal data                   | [contact@midt.government.bg](mailto:contact@midt.government.bg) or an [issue from a template](https://github.com/midt-bg/sigma/issues/new/choose) |

You can write in Bulgarian or English. Nothing in this project forwards a report for you: you send it.
GOVCERT's procedure applies to cybersecurity reports only; the rest are received by the team at the general
contact. The project does not state a response time.

## What to include

- that the report is about СИГМА (SIGMA), with the address of the page or the file and line in the code;
- what the problem is and what it leads to;
- the shortest steps that show it, and when you saw it;
- how to reach you, if you wish.

If you come across other people's personal data or access you should not have, stop there, describe what you
saw and do not attach the data itself.

## In scope

- the site <https://sigma.midt.bg>, including its CSV and JSON addresses;
- the code in this repository: the site (`apps/web`), the data refresh (`apps/etl`), the shared packages,
  the scripts and the workflows.

Public procurement data is public by design. Being able to read or download it is not a vulnerability.

## Out of scope

These systems are not part of СИГМА. The project only reads what they publish and **gives no permission to
test them**:

- the national registries and data sources: ЦАИС ЕОП and the public procurement register (АОП), the
  Commercial Register, the register of declarations, the systems of the National Revenue Agency (НАП) and
  the other external sources;
- the ministry's other sites and services, including the other addresses under `midt.bg`;
- the platforms the project runs on (Cloudflare, GitHub). They have channels of their own.

## What not to do

- load or interrupt the service, run mass automated scans, or get around the rate limits;
- read other people's or non-public data, change or delete data, or leave access behind for later;
- use secrets, keys or passwords you find, even only to check whether they work;
- phishing, deception or pressure on staff or users, or physical access;
- publish details before the problem is fixed.

Test on a copy of your own: the project runs locally with sample data (see the [README](README.md)). This
text does not authorise anything the law prohibits.
