# 홀리데이 카드 명단

매년 누구에게 카드를 받았고 보냈는지, 올해 누구에게 보낼지를 가족이 함께 기록합니다.

**웹에서 쓰기:** https://chococula.github.io/holiday-cards/

- 허용된 Google 계정으로 로그인해야 명단을 볼 수 있습니다.
- 명단(이름, 주소, 기록)은 Firebase Firestore에 저장됩니다. 이 저장소에는 프로그램만 있고 명단은 없습니다.
- 접근 권한은 Firebase 콘솔의 Firestore 규칙에 적은 이메일로 정합니다. 형식은 `firestore.rules.example`에 있습니다.
- 추가, 수정, 삭제는 누가 언제 했는지 변경 기록에 남고, 삭제한 사람은 되살릴 수 있습니다.
- 온라인 DB가 최종본입니다. "확정"하면 그날의 전체 명단이 날짜별 버전으로 저장되고, 이전 버전을 보거나 되돌릴 수 있습니다. 확정하지 않은 날의 마지막 상태도 다음에 열 때 자동으로 저장됩니다.
- DB는 연도별로 따로 있습니다. 새해가 되면 전년도 DB를 이어받은 새 DB가 만들어지고, 지난 연도는 그대로 남습니다.
- Excel 주소록은 DB가 비어 있을 때 한 번만 가져옵니다. 날짜별 버전은 Excel로 받을 수 있습니다.

**Mac에서 파일로만 쓰기:** 주소록을 이 폴더에 넣고 `카드명단 열기.command`를 더블클릭합니다. 온라인 명단과는 연결되지 않습니다.

`vendor/`에는 [Firebase JS SDK](https://firebase.google.com) 13.5.1 (Apache-2.0), [Pyodide](https://pyodide.org) 314.0.8 (MPL-2.0), [openpyxl](https://openpyxl.readthedocs.io) 3.1.5 (MIT), et_xmlfile 2.0.0 (MIT)이 들어 있습니다.
