package datagen

import (
	"fmt"
	"math/rand/v2"
)

var cnSurnames = []string{
	"王", "李", "张", "刘", "陈", "杨", "黄", "赵", "周", "吴",
	"徐", "孙", "马", "朱", "胡", "郭", "何", "林", "高", "罗",
	"郑", "梁", "谢", "宋", "唐", "许", "邓", "冯", "韩", "曹",
	"曾", "彭", "萧", "蔡", "潘", "田", "董", "袁", "于", "余",
	"叶", "蒋", "杜", "苏", "魏", "程", "吕", "丁", "沈", "任",
	"姚", "卢", "傅", "钟", "姜", "崔", "谭", "廖", "范", "汪",
	"陆", "金", "石", "戴", "贾", "韦", "夏", "邱", "方", "侯",
	"邹", "熊", "孟", "秦", "白", "江", "阎", "薛", "尹", "段",
	"雷", "黎", "史", "龙", "陶", "贺", "顾", "毛", "郝", "龚",
	"邵", "万", "钱", "严", "覃", "武", "戚", "莫", "孔", "向",
}

var cnGivenChars = []string{
	"伟", "芳", "娜", "敏", "静", "丽", "强", "磊", "洋", "艳",
	"勇", "军", "杰", "娟", "涛", "明", "超", "秀", "霞", "平",
	"刚", "桂", "英", "华", "亮", "梅", "鑫", "浩", "宇", "欣",
	"婷", "涵", "梓", "轩", "博", "睿", "晨", "阳", "悦", "怡",
	"佳", "宁", "航", "泽", "霖", "俊", "峰", "凯", "琳", "雪",
	"琪", "嘉", "豪", "瑞", "思", "远", "文", "斌", "哲", "熙",
	"语", "彤", "诺", "宸", "铭", "安", "乐", "清", "然", "恒",
	"成", "辉", "旭", "东", "南", "北", "林", "森", "玉", "洁",
	"雅", "诗", "韵", "朗", "逸", "飞", "跃", "翔", "志", "远",
	"宏", "达", "兴", "盛", "荣", "昌", "康", "健", "德", "厚",
}

var cnMobilePrefixes = []string{
	"130", "131", "132", "133", "134", "135", "136", "137", "138", "139",
	"150", "151", "152", "155", "156", "157", "158", "159",
	"176", "177", "178", "180", "181", "182", "183", "185", "186", "187", "188", "189",
	"198", "199",
}

var cnRegions = []struct {
	province string
	city     string
	district string
}{
	{"北京市", "北京市", "海淀区"},
	{"北京市", "北京市", "朝阳区"},
	{"上海市", "上海市", "浦东新区"},
	{"上海市", "上海市", "徐汇区"},
	{"广东省", "深圳市", "南山区"},
	{"广东省", "深圳市", "福田区"},
	{"广东省", "广州市", "天河区"},
	{"浙江省", "杭州市", "余杭区"},
	{"浙江省", "杭州市", "西湖区"},
	{"江苏省", "南京市", "鼓楼区"},
	{"江苏省", "苏州市", "工业园区"},
	{"四川省", "成都市", "高新区"},
	{"湖北省", "武汉市", "洪山区"},
	{"陕西省", "西安市", "雁塔区"},
	{"福建省", "厦门市", "思明区"},
	{"山东省", "青岛市", "市南区"},
	{"重庆市", "重庆市", "渝北区"},
	{"天津市", "天津市", "和平区"},
}

var cnStreets = []string{
	"中关村大街", "科技园路", "世纪大道", "深南大道", "文三路", "中山路",
	"天府大道", "光谷大道", "高新南一道", "软件园二路", "滨海大道", "解放碑步行街",
	"长宁路", "建国门外大街", "湖滨路", "星海街", "学院路", "和平大道",
}

var cnCompanyPrefixes = []string{
	"华云", "星河", "启航", "智联", "天枢", "数科", "极光", "青云", "新纪元", "博远",
	"盛景", "恒通", "锐捷", "明德", "卓越", "信达", "创维", "远景", "中科", "聚力",
	"领航", "腾跃", "海纳", "万象", "飞跃", "鼎盛", "宏图", "蓝鲸", "鲲鹏", "云帆",
}

var cnCompanyIndustries = []string{
	"信息技术", "网络科技", "数据服务", "软件开发", "智能制造", "云计算",
	"电子科技", "供应链管理", "电子商务", "物联网", "数字科技", "企业服务",
}

var cnCompanySuffixes = []string{
	"有限公司", "股份有限公司", "科技有限公司", "集团有限公司",
}

func randomCNName(rng *rand.Rand) string {
	surname := cnSurnames[rng.IntN(len(cnSurnames))]
	if rng.IntN(4) == 0 {
		return surname + cnGivenChars[rng.IntN(len(cnGivenChars))]
	}
	return surname + cnGivenChars[rng.IntN(len(cnGivenChars))] + cnGivenChars[rng.IntN(len(cnGivenChars))]
}

func randomCNPhone(rng *rand.Rand) string {
	prefix := cnMobilePrefixes[rng.IntN(len(cnMobilePrefixes))]
	return fmt.Sprintf("%s%04d%04d", prefix, rng.IntN(10000), rng.IntN(10000))
}

func randomCNAddress(rng *rand.Rand) string {
	reg := cnRegions[rng.IntN(len(cnRegions))]
	street := cnStreets[rng.IntN(len(cnStreets))]
	no := 1 + rng.IntN(888)
	bldg := 1 + rng.IntN(18)
	room := (1+rng.IntN(25))*100 + 1 + rng.IntN(12)
	if reg.province == reg.city {
		return fmt.Sprintf("%s%s%s%d号%d栋%d室", reg.city, reg.district, street, no, bldg, room)
	}
	return fmt.Sprintf("%s%s%s%s%d号%d栋%d室", reg.province, reg.city, reg.district, street, no, bldg, room)
}

func randomCNCompany(rng *rand.Rand) string {
	reg := cnRegions[rng.IntN(len(cnRegions))]
	cityShort := reg.city
	if len(cityShort) > 3 {
		// Trim trailing "市" cleanly
		r := []rune(cityShort)
		if r[len(r)-1] == '市' {
			cityShort = string(r[:len(r)-1])
		}
	}
	return cityShort +
		cnCompanyPrefixes[rng.IntN(len(cnCompanyPrefixes))] +
		cnCompanyIndustries[rng.IntN(len(cnCompanyIndustries))] +
		cnCompanySuffixes[rng.IntN(len(cnCompanySuffixes))]
}
